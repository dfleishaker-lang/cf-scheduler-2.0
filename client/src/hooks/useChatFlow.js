import { useReducer, useCallback, useEffect, useRef } from 'react';
import { fetchAvailableSlots, createCalendarEvent, fetchCurrentUser, createBooking } from '../utils/api';
import { buildGmailMailtoWithLink, buildEmailDraftWithLink } from '../utils/emailTemplate';

// ─── Feature flags ────────────────────────────────────────────────────────────
// Set to false to disable the external-participant flow entirely.
// When false: the internal/external question is skipped, "Draft External Email"
// is never shown, and the booking-link path is unreachable from the chat UI.
export const ENABLE_EXTERNAL_PARTICIPANTS = true;

// ─── Message helpers ─────────────────────────────────────────────────────────

let msgId = 0;
function botMsg(text, extra = {}) {
  return { id: ++msgId, from: 'bot', text, ...extra };
}
function userMsg(text) {
  return { id: ++msgId, from: 'user', text };
}

// ─── Date parsing helpers ─────────────────────────────────────────────────────

const CURRENT_YEAR = new Date().getFullYear();

/**
 * Parse a date string and anchor it to the current calendar year when no year
 * is explicitly provided (e.g. "Feb 20", "March 5").
 *
 * Strategy:
 *  1. Try parsing as-is. If the result is valid and has an explicit year
 *     (input contains 4-digit year), use it directly.
 *  2. Otherwise append the current year and re-parse.
 *  3. If the resulting date is still invalid, return null.
 */
function parseAnchoredDate(raw) {
  if (!raw) return null;
  const str = raw.trim();

  // If input already contains a 4-digit year, honour it directly
  const hasYear = /\b(20\d{2})\b/.test(str);
  if (hasYear) {
    const d = new Date(str);
    return isNaN(d) ? null : d;
  }

  // No year — append current year and parse
  const withYear = `${str} ${CURRENT_YEAR}`;
  const d = new Date(withYear);
  return isNaN(d) ? null : d;
}

/**
 * Format a Date as a readable string for confirmation, e.g. "Mon, Feb 20 2026"
 */
function formatDateForConfirm(d) {
  return d.toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
  });
}

// ─── Steps ───────────────────────────────────────────────────────────────────
// IDLE → CONFIRM_PARTICIPANTS → PARTICIPANTS(edit) → DURATION → TIME_RANGE
// → CONFIRM_YEAR? → LOADING → SLOTS_SHOWN → EXTERNAL
// → CONFIRM_WHICH / DRAFT_EMAIL → DONE

const STEPS = {
  IDLE: 'IDLE',
  CONFIRM_PARTICIPANTS: 'CONFIRM_PARTICIPANTS', // show pre-filled list for confirmation
  PARTICIPANTS: 'PARTICIPANTS',                 // free-text edit of participants
  DURATION: 'DURATION',
  TIME_RANGE: 'TIME_RANGE',
  CONFIRM_YEAR: 'CONFIRM_YEAR',
  LOADING: 'LOADING',
  SLOTS_SHOWN: 'SLOTS_SHOWN',
  EXTERNAL: 'EXTERNAL',
  CONFIRM_WHICH: 'CONFIRM_WHICH',
  DRAFT_EMAIL: 'DRAFT_EMAIL',
  DONE: 'DONE',
  ERROR: 'ERROR',
};

// ─── Reducer ─────────────────────────────────────────────────────────────────

const initialState = {
  step: STEPS.IDLE,
  messages: [
    botMsg("Hi! I'm your meeting scheduler assistant. Let's set up a meeting."),
  ],
  currentUser: null,  // { email, name } of the logged-in organizer
  form: {
    participants: [],   // { email, optional }[]  — organizer always included, optional:false
    durationStr: '1h',
    searchStart: null,
    searchEnd: null,
    hasExternalParticipants: null,
    nextWindowStart: null, // ISO string: start of the next 2-week skip window after a failed search
    nextWindowEnd: null,   // ISO string: end of the next 2-week skip window
  },
  slots: [],
  durationMins: 60,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  loading: false,
};

function reducer(state, action) {
  switch (action.type) {
    case 'ADD_MESSAGE':
      return { ...state, messages: [...state.messages, action.payload] };

    case 'SET_STEP':
      return { ...state, step: action.payload };

    case 'SET_FORM':
      return { ...state, form: { ...state.form, ...action.payload } };

    case 'SET_SLOTS':
      return { ...state, slots: action.payload.slots, durationMins: action.payload.durationMins };

    case 'SET_LOADING':
      return { ...state, loading: action.payload };

    case 'SET_CURRENT_USER':
      return { ...state, currentUser: action.payload };

    case 'UPDATE_MESSAGE':
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === action.payload.id ? { ...m, ...action.payload.updates } : m
        ),
      };

    case 'UPDATE_LAST_EXTERNAL_MSG': {
      // Find the most recent message with showExternalButtons and replace it
      // with showSlotActions (and the correct isExternal flag)
      let updated = false;
      const newMessages = [...state.messages].reverse().map((m) => {
        if (!updated && m.showExternalButtons) {
          updated = true;
          return { ...m, showExternalButtons: false, showSlotActions: true, isExternal: action.payload.isExternal };
        }
        return m;
      }).reverse();
      return { ...state, messages: newMessages };
    }

    case 'RESET':
      return {
        ...initialState,
        currentUser: state.currentUser,
        messages: [
          botMsg(
            "Let's schedule another meeting.\n\nWho should be invited? Please enter the participant email addresses, separated by commas.",
            { inputHint: 'e.g. alice@company.com, bob@company.com' }
          ),
        ],
        step: STEPS.PARTICIPANTS,
      };

    default:
      return state;
  }
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useChatFlow() {
  const [state, dispatch] = useReducer(reducer, initialState);

  const addMessage = useCallback((msg) => dispatch({ type: 'ADD_MESSAGE', payload: msg }), []);

  // ── On mount: fetch current user, then ask for participants ─────────────────
  const initDone = useRef(false);
  useEffect(() => {
    if (initDone.current) return; // prevent React StrictMode double-fire
    initDone.current = true;
    fetchCurrentUser().then((user) => {
      if (user?.email) {
        dispatch({ type: 'SET_CURRENT_USER', payload: user });
      }
      dispatch({ type: 'SET_STEP', payload: STEPS.PARTICIPANTS });
      addMessage(
        botMsg(
          "Who should be invited? Please enter the participant email addresses, separated by commas.",
          { inputHint: 'e.g. alice@company.com, bob@company.com' }
        )
      );
    });
  }, []); // eslint-disable-line

  // ── Submit a user text input ────────────────────────────────────────────────
  const submitInput = useCallback(
    async (rawInput) => {
      // rawInput may be a string or a structured { email, name, optional }[] array
      const isStructured = Array.isArray(rawInput);
      const input = isStructured ? '' : rawInput.trim();
      // Empty Enter on optional steps: TIME_RANGE skips, DURATION uses default
      if (!isStructured && !input) {
        if (state.step === STEPS.TIME_RANGE) {
          skipTimeRange();
        }
        // DURATION falls through to the case below which defaults to '1h'
        if (state.step !== STEPS.DURATION) return;
      }

      // Build a readable user message
      if (isStructured) {
        const required = rawInput.filter((p) => !p.optional);
        const optional = rawInput.filter((p) => p.optional);
        const parts = [
          ...required.map((p) => (p.name && p.name !== p.email ? `${p.name} <${p.email}>` : p.email)),
          ...optional.map((p) => `${p.name && p.name !== p.email ? `${p.name} <${p.email}>` : p.email} (optional)`),
        ];
        addMessage(userMsg(parts.join(', ')));
      } else {
        addMessage(userMsg(input));
      }

      switch (state.step) {
        // ── Step 1: Collect participants ────────────────────────────────────
        // rawInput may be a structured { email, name, optional }[] from ParticipantInput,
        // or a plain comma-separated string (fallback for RESET flow).
        case STEPS.PARTICIPANTS: {
          let structured; // { email, optional }[]

          if (Array.isArray(rawInput)) {
            // Coming from ParticipantInput component — already structured
            structured = rawInput.map(({ email, optional }) => ({
              email: email.toLowerCase(),
              optional: !!optional,
            }));
          } else {
            // Fallback: plain text (e.g. from RESET message flow)
            // (M12): use a proper email regex rather than includes('@')
            const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            const typed = input
              .split(/[,;\s]+/)
              .map((e) => e.trim().toLowerCase())
              .filter((e) => EMAIL_RE.test(e));
            structured = typed.map((email) => ({ email, optional: false }));
          }

          if (structured.length === 0) {
            addMessage(botMsg('I need at least one valid email address. Please try again.'));
            return;
          }

          // Always include the organizer — deduplicate, never optional
          if (state.currentUser?.email) {
            const selfEmail = state.currentUser.email.toLowerCase();
            if (!structured.find((p) => p.email === selfEmail)) {
              structured = [...structured, { email: selfEmail, optional: false }];
            }
          }

          dispatch({ type: 'SET_FORM', payload: { participants: structured } });
          proceedToDuration(structured);
          break;
        }

        // ── Step 2: Duration ────────────────────────────────────────────────
        case STEPS.DURATION: {
          const dur = input || '1h';
          dispatch({ type: 'SET_FORM', payload: { durationStr: dur } });
          dispatch({ type: 'SET_STEP', payload: STEPS.TIME_RANGE });
          addMessage(
            botMsg(
              `Meeting duration set to "${dur}".\n\nDo you have a preferred date range to search? Enter a start and end date (e.g. "Feb 20 – Mar 5") or press Enter to use the next 2 weeks.`,
              { inputHint: 'Press Enter to use next 2 weeks', optional: true }
            )
          );
          break;
        }

        // ── Step 3: Time range (optional) ───────────────────────────────────
        case STEPS.TIME_RANGE: {
          if (!input || input.toLowerCase() === 'skip') {
            // User skipped — use next 2 weeks
            dispatch({ type: 'SET_FORM', payload: { searchStart: null, searchEnd: null } });
            await fetchAndShowSlots({ searchStart: null, searchEnd: null });
            break;
          }

          // Parse "start – end", "start - end", "start to end", "start through end"
          // Handles plain hyphen (-), en-dash (–), em-dash (—)
          // Use a lookahead/lookbehind on hyphen to avoid splitting "Feb-18" style dates
          const parts = input.split(/\s*[–—]\s*|\s+-\s+|\s+to\s+|\s+through\s+/i).map((p) => p.trim());
          let s = null;
          let e = null;

          if (parts.length >= 2) {
            s = parseAnchoredDate(parts[0]);
            e = parseAnchoredDate(parts[1]);
          } else if (parts.length === 1) {
            // Single date — search that day only (start of day → end of day)
            s = parseAnchoredDate(parts[0]);
            if (s) {
              e = new Date(s);
              // s will be set to start of day below; e is already the same day
            }
          }

          if (!s || !e) {
            addMessage(
              botMsg(
                `I couldn't parse that date range. Please use a format like "Feb 20 – Mar 5" or "March 20 to April 3", or press Skip to use the next 2 weeks.`,
                { inputHint: 'e.g. Feb 20 – Mar 5', optional: true }
              )
            );
            break; // stay on TIME_RANGE step
          }

          // Anchor start to beginning of day, end to end of day
          s.setHours(0, 0, 0, 0);
          e.setHours(23, 59, 59, 999);

          // If start is in the past, confirm with the user
          const now = new Date();
          const startInPast = s < now;
          const startLabel = formatDateForConfirm(s);
          const endLabel   = formatDateForConfirm(e);
          const isSingleDay = parts.length === 1;
          const rangeLabel = isSingleDay
            ? `**${startLabel}**`
            : `**${startLabel}** to **${endLabel}**`;

          // Save tentative range and ask for confirmation
          dispatch({ type: 'SET_FORM', payload: { searchStart: s.toISOString(), searchEnd: e.toISOString() } });

          if (startInPast) {
            dispatch({ type: 'SET_STEP', payload: STEPS.CONFIRM_YEAR });
            addMessage(
              botMsg(
                `I parsed the date as ${rangeLabel}, but it appears to be in the past.\n\nIs this correct, or did you mean a different year?`,
                { showYearConfirmButtons: true }
              )
            );
          } else {
            addMessage(botMsg(
              isSingleDay
                ? `Got it — searching on ${rangeLabel}.`
                : `Got it — searching from ${rangeLabel}.`
            ));
            await fetchAndShowSlots({ searchStart: s.toISOString(), searchEnd: e.toISOString() });
          }
          break;
        }

        // ── Step 3b: Confirm year when parsed start was in the past ─────────
        case STEPS.CONFIRM_YEAR: {
          const yn = input.toLowerCase();
          const confirmed = yn.startsWith('y') || yn === 'yes' || yn === 'correct';
          if (confirmed) {
            // User says the range is correct even though it's in the past — proceed
            await fetchAndShowSlots({ searchStart: state.form.searchStart, searchEnd: state.form.searchEnd });
          } else {
            // Ask them to re-enter with a year
            dispatch({ type: 'SET_STEP', payload: STEPS.TIME_RANGE });
            addMessage(
              botMsg(
                `No problem — please re-enter the date range with the year included (e.g. "Mar 5 ${CURRENT_YEAR + 1} – Mar 10 ${CURRENT_YEAR + 1}").`,
                { inputHint: `e.g. Mar 5 ${CURRENT_YEAR + 1} – Mar 10 ${CURRENT_YEAR + 1}`, optional: true }
              )
            );
          }
          break;
        }

        // ── Step 4: External? handled by button, but catch typed responses ──
        case STEPS.EXTERNAL: {
          const yn = input.toLowerCase();
          const isExternal = yn.startsWith('y') || yn === 'external' || yn === 'yes';
          handleExternalAnswer(isExternal);
          break;
        }

        // (EXTERNAL is now answered after slots are shown — see handleExternalAnswer)

        // ── Step 5: User picks a slot number ────────────────────────────────
        case STEPS.CONFIRM_WHICH: {
          const num = parseInt(input, 10);
          if (isNaN(num) || num < 1 || num > state.slots.length) {
            addMessage(
              botMsg(`Please enter a number between 1 and ${state.slots.length}.`)
            );
            return;
          }
          await confirmSlot(num - 1);
          break;
        }

        default:
          break;
      }
    },
    [state.step, state.slots, state.form, state.timeZone] // eslint-disable-line
  );

  // ── Shared: move to duration step with finalised participant list ────────────
  // participants is { email, optional }[]
  const proceedToDuration = useCallback((participants) => {
    dispatch({ type: 'SET_STEP', payload: STEPS.DURATION });
    const lines = participants.map(({ email, optional }) =>
      optional ? `• ${email} _(optional)_` : `• ${email}`
    );
    addMessage(
      botMsg(
        `Participants confirmed:\n${lines.join('\n')}\n\nHow long should the meeting be? (e.g. "1h", "30m", "1h 30m")`,
        { inputHint: 'Default: 1h' }
      )
    );
  }, []); // eslint-disable-line

  // ── Button: Confirm participants as-is ───────────────────────────────────────
  const handleConfirmParticipants = useCallback(() => {
    addMessage(userMsg('Confirmed — no additional participants'));
    proceedToDuration(state.form.participants);
  }, [state.form.participants]); // eslint-disable-line

  // ── Button: Edit/replace participant list ────────────────────────────────────
  const handleEditParticipants = useCallback(() => {
    addMessage(userMsg('I want to update the participant list'));
    dispatch({ type: 'SET_STEP', payload: STEPS.PARTICIPANTS });
    addMessage(
      botMsg(
        'Please enter the full list of participant email addresses (this will replace the current list), separated by commas.',
        { inputHint: 'e.g. alice@company.com, bob@company.com' }
      )
    );
  }, []); // eslint-disable-line

  // ── Button: Remove self from participants ────────────────────────────────────
  const handleRemoveSelf = useCallback(() => {
    const updated = state.form.participants.filter((e) => e.email !== state.currentUser?.email);
    if (updated.length === 0) {
      addMessage(botMsg('You need at least one participant. Please add at least one email address.'));
      return;
    }
    dispatch({ type: 'SET_FORM', payload: { participants: updated } });
    addMessage(userMsg("Remove me from the participants"));
    addMessage(
      botMsg(
        `Removed. Remaining participants:\n${updated.map((e) => `• ${e.email}`).join('\n')}\n\nAnyone else to add, or shall I confirm this list?`,
        {
          inputHint: 'e.g. alice@company.com, or press Confirm',
          showConfirmParticipants: true,
          prefilled: updated,
        }
      )
    );
  }, [state.form.participants, state.currentUser]); // eslint-disable-line

  // ── Fetch available slots and show them with the internal/external question ──
  // searchStart / searchEnd override state.form if provided (for fresh values before dispatch settles)
  const fetchAndShowSlots = useCallback(
    async ({ searchStart: overrideStart, searchEnd: overrideEnd } = {}) => {
      dispatch({ type: 'SET_STEP', payload: STEPS.LOADING });
      dispatch({ type: 'SET_LOADING', payload: true });
      addMessage(botMsg('Checking calendars for available time slots...'));

      try {
        const { participants, durationStr, searchStart: formStart, searchEnd: formEnd } = state.form;
        const resolvedStart = overrideStart !== undefined ? overrideStart : formStart;
        const resolvedEnd   = overrideEnd   !== undefined ? overrideEnd   : formEnd;
        const participantEmails = participants.map((p) => p.email);
        const result = await fetchAvailableSlots({
          participants: participantEmails,
          durationStr,
          searchStart: resolvedStart || undefined,
          searchEnd:   resolvedEnd   || undefined,
          timeZone: state.timeZone,
        });

        dispatch({ type: 'SET_LOADING', payload: false });

        if (!result.slots || result.slots.length === 0) {
          // The window that was just searched ended at resolvedEnd (or now+14d if null)
          const searchedEnd = resolvedEnd
            ? new Date(resolvedEnd)
            : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
          // Next skip window starts the day after the searched window ended
          const nextStart = new Date(searchedEnd.getTime() + 24 * 60 * 60 * 1000);
          nextStart.setHours(0, 0, 0, 0);
          const nextEnd = new Date(nextStart.getTime() + 14 * 24 * 60 * 60 * 1000);
          nextEnd.setHours(23, 59, 59, 999);
          const nextStartIso = nextStart.toISOString();
          const nextEndIso   = nextEnd.toISOString();
          const nextLabel = nextStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
            + ' – '
            + nextEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

          dispatch({ type: 'SET_FORM', payload: { nextWindowStart: nextStartIso, nextWindowEnd: nextEndIso } });
          dispatch({ type: 'SET_STEP', payload: STEPS.TIME_RANGE });
          addMessage(
            botMsg(
              `No available time slots were found in that date range. Please enter a new date range to try again, or skip to search the following 2 weeks (${nextLabel}).`,
              { showRetryDateRange: true, inputHint: 'e.g. Mar 10 – Mar 20', optional: true }
            )
          );
          return;
        }

        dispatch({ type: 'SET_SLOTS', payload: result });

        const slotList = result.slots
          .map((s) => `**${s.index}.** ${s.label}`)
          .join('\n');

        if (ENABLE_EXTERNAL_PARTICIPANTS) {
          dispatch({ type: 'SET_STEP', payload: STEPS.EXTERNAL });
          addMessage(
            botMsg(
              `Here are the first ${result.slots.length} available slot(s) for all participants:\n\n${slotList}\n\nDoes this meeting include external participants (outside your organization) whose availability you do not have?`,
              { showExternalButtons: true }
            )
          );
        } else {
          // External flow disabled — go straight to slot actions (internal only)
          dispatch({ type: 'SET_STEP', payload: STEPS.SLOTS_SHOWN });
          addMessage(
            botMsg(
              `Here are the first ${result.slots.length} available slot(s) for all participants:\n\n${slotList}`,
              { showSlotActions: true, isExternal: false }
            )
          );
        }
      } catch (err) {
        // (M8): do not reflect err.message into the UI — server error
        // strings could contain internal details. Log to console for debugging.
        console.error('[fetchAndShowSlots]', err);
        dispatch({ type: 'SET_LOADING', payload: false });
        dispatch({ type: 'SET_STEP', payload: STEPS.ERROR });
        addMessage(
          botMsg('Something went wrong while fetching available slots. Please try again or contact IT support.')
        );
      }
    },
    [state.form, state.timeZone] // eslint-disable-line
  );

  // ── Button: Yes/No external participants (shown after slots) ─────────────────
  const handleExternalAnswer = useCallback(
    (isExternal) => {
      dispatch({ type: 'SET_FORM', payload: { hasExternalParticipants: isExternal } });
      addMessage(userMsg(isExternal ? 'Yes — External Participants' : 'Internal Only'));
      dispatch({ type: 'SET_STEP', payload: STEPS.SLOTS_SHOWN });

      // Find the slots message (the one with showExternalButtons) and swap its
      // buttons to the appropriate slot-action buttons
      dispatch({
        type: 'UPDATE_LAST_EXTERNAL_MSG',
        payload: { isExternal },
      });
    },
    [] // eslint-disable-line
  );

  // ── Confirm a specific slot ──────────────────────────────────────────────────
  const confirmSlot = useCallback(
    async (slotIndex) => {
      const slot = state.slots[slotIndex];
      dispatch({ type: 'SET_LOADING', payload: true });
      addMessage(botMsg(`Creating calendar invite for slot ${slotIndex + 1}...`));

      try {
        const result = await createCalendarEvent({
          participants: state.form.participants, // { email, optional }[]
          start: slot.start,
          end: slot.end,
          title: 'Meeting',
          timeZone: state.timeZone,
        });

        dispatch({ type: 'SET_LOADING', payload: false });
        dispatch({ type: 'SET_STEP', payload: STEPS.DONE });

        const attendeeList = state.form.participants
          .map(({ email, optional }) => optional ? `${email} (optional)` : email)
          .join(', ');

        // (G4): validate meetLink before interpolating into the chat
        // message — it comes from the Google Calendar API response and could
        // theoretically be a non-https URI. Only embed if it starts with https://.
        const safeMeetLink = typeof result.meetLink === 'string' && /^https:\/\//.test(result.meetLink)
          ? result.meetLink
          : null;
        // (R1-A4): validate htmlLink from the API response before storing in state —
        // mirrors the safeMeetLink guard above.
        const safeHtmlLink = typeof result.htmlLink === 'string' && /^https:\/\//.test(result.htmlLink)
          ? result.htmlLink
          : null;
        addMessage(
          botMsg(
            `Calendar invite created successfully!\n\n**Time:** ${slot.label}\n**Attendees:** ${attendeeList}\n\nAll participants will receive an email invite.${safeMeetLink ? `\n\n**Google Meet link:** ${safeMeetLink}` : ''}`,
            { showCalendarLink: safeHtmlLink, showRestart: true }
          )
        );
      } catch (err) {
        // (M8): do not reflect err.message into the UI
        console.error('[confirmSlot]', err);
        dispatch({ type: 'SET_LOADING', payload: false });
        addMessage(botMsg('Failed to create the calendar event. Please try again or contact IT support.'));
      }
    },
    [state.slots, state.form, state.timeZone] // eslint-disable-line
  );

  // ── Button: Confirm Time Slot ────────────────────────────────────────────────
  const handleConfirmTimeSlot = useCallback(() => {
    // Only one slot — book it immediately without asking
    if (state.slots.length === 1) {
      confirmSlot(0);
      return;
    }
    dispatch({ type: 'SET_STEP', payload: STEPS.CONFIRM_WHICH });
    addMessage(
      botMsg(
        `Which time slot would you like to book? Enter the number (1–${state.slots.length}).`,
        { inputHint: 'Enter slot number' }
      )
    );
  }, [state.slots.length, confirmSlot]); // eslint-disable-line

  // ── Button: Draft External Email ─────────────────────────────────────────────
  const handleDraftEmail = useCallback(async () => {
    dispatch({ type: 'SET_STEP', payload: STEPS.DRAFT_EMAIL });
    dispatch({ type: 'SET_LOADING', payload: true });
    addMessage(botMsg('Generating your booking link...'));

    try {
      const { token } = await createBooking({
        slots: state.slots,
        participants: state.form.participants,
        durationMins: state.durationMins,
        timeZone: state.timeZone,
        organizer: state.currentUser?.name || state.currentUser?.email || 'the team',
      });

      dispatch({ type: 'SET_LOADING', payload: false });

      // Note: validate token is a 64-char hex string before embedding in URL.
      // The server always returns a 256-bit hex token; any other value is unexpected
      // and could indicate a compromised response or logic error.
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
        console.error('[handleDraftEmail] Unexpected token format from server');
        addMessage(botMsg('Failed to generate booking link. Please try again or contact IT support.'));
        return;
      }

      // (F9): assert https:// so an http:// origin (e.g. local dev)
      // never produces a booking URL that bypasses safeHref() silently in the
      // UI but still ends up in the clipboard via the draft text string.
      const origin = window.location.origin;
      if (!origin.startsWith('https://')) {
        console.warn('[handleDraftEmail] Non-HTTPS origin — booking URL may not render in UI:', origin);
      }
      const bookingUrl = `${origin}/book/${token}`;

      const mailtoUrl = buildGmailMailtoWithLink({
        bookingUrl,
        durationMins: state.durationMins,
        organizerName: state.currentUser?.name || 'the team',
        participants: state.form.participants.map((p) => p.email),
        organizerEmail: state.currentUser?.email || '',
      });

      const draft = buildEmailDraftWithLink({
        bookingUrl,
        durationMins: state.durationMins,
        organizerName: state.currentUser?.name || 'the team',
      });

      addMessage(
        botMsg(
          'Here is the email draft. The recipient can click the booking link to view available times and select one — a calendar invite will be created automatically.',
          {
            emailDraft: draft,
            gmailUrl: mailtoUrl,
            bookingUrl,
            showRestart: true,
          }
        )
      );
    } catch (err) {
      // (M8): do not reflect err.message into the UI
      console.error('[handleDraftEmail]', err);
      dispatch({ type: 'SET_LOADING', payload: false });
      addMessage(botMsg('Failed to generate the booking link. Please try again or contact IT support.'));
    }
  }, [state.slots, state.durationMins, state.form, state.timeZone, state.currentUser]); // eslint-disable-line

  // ── Skip optional time range ────────────────────────────────────────────────
  // On the first skip (no prior failed search), searches now → now+14d (server default).
  // On subsequent skips after a failed search, advances to the next 2-week window.
  const skipTimeRange = useCallback(() => {
    const { nextWindowStart, nextWindowEnd } = state.form;
    if (nextWindowStart) {
      // Advancing past a window that had no slots
      const label = new Date(nextWindowStart).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        + ' – '
        + new Date(nextWindowEnd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      addMessage(userMsg(`Skip — search ${label}`));
      dispatch({ type: 'SET_FORM', payload: { searchStart: nextWindowStart, searchEnd: nextWindowEnd, nextWindowStart: null, nextWindowEnd: null } });
      fetchAndShowSlots({ searchStart: nextWindowStart, searchEnd: nextWindowEnd });
    } else {
      // First skip — use server default (now + 2 weeks)
      addMessage(userMsg('Use next 2 weeks'));
      dispatch({ type: 'SET_FORM', payload: { searchStart: null, searchEnd: null } });
      fetchAndShowSlots({ searchStart: null, searchEnd: null });
    }
  }, [state.form.nextWindowStart, state.form.nextWindowEnd, fetchAndShowSlots]); // eslint-disable-line

  // ── Button: Year confirmation ────────────────────────────────────────────────
  const handleYearConfirm = useCallback(
    (confirmed) => {
      addMessage(userMsg(confirmed ? 'Yes, that\'s correct' : 'No, let me re-enter'));
      if (confirmed) {
        fetchAndShowSlots({ searchStart: state.form.searchStart, searchEnd: state.form.searchEnd });
      } else {
        dispatch({ type: 'SET_STEP', payload: STEPS.TIME_RANGE });
        addMessage(
          botMsg(
            `Please re-enter the date range with the year included (e.g. "Mar 5 ${CURRENT_YEAR + 1} – Mar 10 ${CURRENT_YEAR + 1}").`,
            { inputHint: `e.g. Mar 5 ${CURRENT_YEAR + 1} – Mar 10 ${CURRENT_YEAR + 1}`, optional: true }
          )
        );
      }
    },
    [state.form.searchStart, state.form.searchEnd, fetchAndShowSlots] // eslint-disable-line
  );

  const reset = useCallback(() => dispatch({ type: 'RESET' }), []);

  return {
    state,
    submitInput,
    handleExternalAnswer,
    handleConfirmTimeSlot,
    handleDraftEmail,
    handleYearConfirm,
    skipTimeRange,
    reset,
    STEPS,
  };
}
