import { useReducer, useCallback, useEffect, useRef } from 'react';
import { fetchAvailableSlots, createCalendarEvent, fetchCurrentUser, createBooking } from '../utils/api';
import { buildGmailMailtoWithLink, buildEmailDraftWithLink } from '../utils/emailTemplate';

// ─── Feature flags ────────────────────────────────────────────────────────────
// Set to false to disable the external-participant flow entirely.
// When false: the internal/external question is skipped, "Draft External Email"
// is never shown, and the booking-link path is unreachable from the chat UI.
export const ENABLE_EXTERNAL_PARTICIPANTS = true;

// ─── Message helpers ─────────────────────────────────────────────────────────

// (R2-C2): use Date.now() as starting value so msgId never resets to 0 on HMR
// or module re-evaluation — prevents duplicate React keys.
let msgId = Date.now();
function botMsg(text, extra = {}) {
  return { id: ++msgId, from: 'bot', text, ...extra };
}
function userMsg(text) {
  return { id: ++msgId, from: 'user', text };
}

// ─── Date parsing helpers ─────────────────────────────────────────────────────

/**
 * Parse a date string and anchor it to the current calendar year when no year
 * is explicitly provided (e.g. "Feb 20", "March 5").
 *
 * (R2-C1): CURRENT_YEAR is now computed on each call instead of at module
 * load time, so it stays correct across year boundaries (e.g. tab open
 * over midnight Dec 31 → Jan 1).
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
  const currentYear = new Date().getFullYear();

  const hasYear = /\b(20\d{2})\b/.test(str);
  if (hasYear) {
    const d = new Date(str);
    return isNaN(d) ? null : d;
  }

  const withYear = `${str} ${currentYear}`;
  const d = new Date(withYear);
  return isNaN(d) ? null : d;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseRelativeRange(input) {
  const normalized = input.trim().toLowerCase();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start, end;

  if (normalized === 'today') {
    start = today;
    end = new Date(today);
  } else if (normalized === 'tomorrow') {
    start = new Date(today.getTime() + MS_PER_DAY);
    end = new Date(start);
  } else if (normalized === 'this week') {
    const dow = today.getDay();
    const daysToFri = dow <= 5 ? 5 - dow : 12 - dow;
    start = today;
    end = new Date(today.getTime() + daysToFri * MS_PER_DAY);
  } else if (normalized === 'next week') {
    const dow = today.getDay();
    const daysToMonday = dow === 0 ? 1 : 8 - dow;
    start = new Date(today.getTime() + daysToMonday * MS_PER_DAY);
    end = new Date(start.getTime() + 4 * MS_PER_DAY);
  } else if (normalized === 'next month') {
    start = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    end = new Date(now.getFullYear(), now.getMonth() + 2, 0);
  } else if (/^next (\d+|two|three|four|five|six|seven|eight|nine|ten) weeks?$/.test(normalized)) {
    const WEEK_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
    const match = normalized.match(/^next (\d+|\w+) weeks?$/);
    const n = parseInt(match[1], 10) || WEEK_WORDS[match[1]] || 2;
    start = today;
    end = new Date(today.getTime() + (n * 7 - 1) * MS_PER_DAY);
  } else if (/^next (\d+|two|three|four|five|six|seven|eight|nine|ten) days?$/.test(normalized)) {
    const DAY_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
    const match = normalized.match(/^next (\d+|\w+) days?$/);
    const n = parseInt(match[1], 10) || DAY_WORDS[match[1]] || 1;
    start = today;
    end = new Date(today.getTime() + (n - 1) * MS_PER_DAY);
  } else {
    return null;
  }

  return { start, end, _v: 'rel2' };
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
  MEETING_SUBJECT: 'MEETING_SUBJECT',
  MEETING_DESCRIPTION: 'MEETING_DESCRIPTION',
  MEETING_ATTACHMENTS: 'MEETING_ATTACHMENTS',
  // (GAP-4): collect the intended recipient's email before generating the
  // booking link so the worker can lock the link to that specific person.
  RECIPIENT_EMAIL: 'RECIPIENT_EMAIL',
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
    meetingTitle: 'Meeting',
    meetingDescription: '',
    meetingAttachments: [], // Google Drive URLs
    selectedSlotIndex: null,
    recipientEmail: '',     // (GAP-4): intended external recipient email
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
      // Remove external buttons from the slots message
      let updated = false;
      const newMessages = [...state.messages].reverse().map((m) => {
        if (!updated && m.showExternalButtons) {
          updated = true;
          return { ...m, showExternalButtons: false };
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
    fetchCurrentUser()
      .then((user) => {
        if (user?.email) {
          dispatch({ type: 'SET_CURRENT_USER', payload: user });
        }
      })
      .catch((err) => {
        console.error('[init] Failed to fetch current user:', err);
      })
      .finally(() => {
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
      // (R2-M8): cap input length to prevent client-side DoS via oversized messages.
      if (!isStructured && typeof rawInput === 'string' && rawInput.length > 5000) {
        addMessage(botMsg('Input is too long. Please keep it under 5,000 characters.'));
        return;
      }
      const input = isStructured ? '' : rawInput.trim();
      // Empty Enter on optional steps: TIME_RANGE skips, DURATION uses default,
      // MEETING_SUBJECT/MEETING_DESCRIPTION/MEETING_ATTACHMENTS use defaults
      const ALLOW_EMPTY_STEPS = [STEPS.DURATION, STEPS.MEETING_SUBJECT, STEPS.MEETING_DESCRIPTION, STEPS.MEETING_ATTACHMENTS];
      if (!isStructured && !input) {
        if (state.step === STEPS.TIME_RANGE) {
          skipTimeRange();
          return;
        }
        if (!ALLOW_EMPTY_STEPS.includes(state.step)) return;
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
            dispatch({ type: 'SET_FORM', payload: { searchStart: null, searchEnd: null } });
            await fetchAndShowSlots({ searchStart: null, searchEnd: null });
            break;
          }

          let s = null;
          let e = null;
          let isSingleDay = false;

          const relative = parseRelativeRange(input);
          if (relative) {
            s = relative.start;
            e = relative.end;
            isSingleDay = s.getTime() === e.getTime();
          } else {
            const parts = input.split(/\s*[–—]\s*|\s+-\s+|\s+to\s+|\s+through\s+/i).map((p) => p.trim());
            if (parts.length >= 2) {
              s = parseAnchoredDate(parts[0]);
              e = parseAnchoredDate(parts[1]);
            } else if (parts.length === 1) {
              s = parseAnchoredDate(parts[0]);
              if (s) {
                e = new Date(s);
              }
            }
            isSingleDay = parts.length === 1;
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
          const todayMidnight = new Date();
          todayMidnight.setHours(0, 0, 0, 0);
          const startInPast = s < todayMidnight;
          const startLabel = formatDateForConfirm(s);
          const endLabel   = formatDateForConfirm(e);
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
                `No problem — please re-enter the date range with the year included (e.g. "Mar 5 ${new Date().getFullYear() + 1} – Mar 10 ${new Date().getFullYear() + 1}").`,
                { inputHint: `e.g. Mar 5 ${new Date().getFullYear() + 1} – Mar 10 ${new Date().getFullYear() + 1}`, optional: true }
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

        // ── Step 4b: Collect recipient email before generating booking link (GAP-4) ──
        case STEPS.RECIPIENT_EMAIL: {
          const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
          const trimmed = input.trim().toLowerCase();
          if (!trimmed || !EMAIL_RE.test(trimmed) || trimmed.length > 254) {
            addMessage(
              botMsg("Please enter a valid email address for the recipient.", { inputHint: 'e.g. contact@example.com' })
            );
            return;
          }
          dispatch({ type: 'SET_FORM', payload: { recipientEmail: trimmed } });
          addMessage(userMsg(trimmed));
          // Now actually generate the booking link with the recipient email locked in
          await generateBookingLink(trimmed);
          break;
        }

        // ── Step 5: User picks a slot number ────────────────────────────────
        case STEPS.CONFIRM_WHICH: {
          const num = parseInt(input, 10);
          if (isNaN(num) || num < 1 || num > state.slots.length) {
            addMessage(
              botMsg(`Please enter a number between 1 and ${state.slots.length}.`)
            );
            return;
          }
          dispatch({ type: 'SET_FORM', payload: { selectedSlotIndex: num - 1 } });
          promptMeetingSubject();
          break;
        }

        // ── Step 6: Meeting subject (optional) ──────────────────────────────
        case STEPS.MEETING_SUBJECT: {
          const title = input || 'Meeting';
          dispatch({ type: 'SET_FORM', payload: { meetingTitle: title } });
          dispatch({ type: 'SET_STEP', payload: STEPS.MEETING_DESCRIPTION });
          addMessage(
            botMsg(
              `Subject set to "${title}".\n\nWould you like to add a description or agenda for this meeting? Type it below or press Enter to skip.`,
              { inputHint: 'Press Enter to skip', optional: true }
            )
          );
          break;
        }

        // ── Step 7: Meeting description (optional) ──────────────────────────
        case STEPS.MEETING_DESCRIPTION: {
          const desc = input || '';
          dispatch({ type: 'SET_FORM', payload: { meetingDescription: desc } });
          dispatch({ type: 'SET_STEP', payload: STEPS.MEETING_ATTACHMENTS });
          addMessage(
            botMsg(
              desc
                ? `Description added.\n\nWould you like to attach any Google Drive files? Paste the link(s) below (one per line), or press Enter to skip.`
                : `No description added.\n\nWould you like to attach any Google Drive files? Paste the link(s) below (one per line), or press Enter to skip.`,
              { inputHint: 'Paste Google Drive link(s) or press Enter to skip', optional: true }
            )
          );
          break;
        }

        // ── Step 8: Attachments — Google Drive links (optional) ─────────────
        case STEPS.MEETING_ATTACHMENTS: {
          let attachments = [];
          if (input) {
            const DRIVE_URL_RE = /^https:\/\/(docs|drive|sheets|slides)\.google\.com\//;
            attachments = input.split(/[\n,]+/).map((s) => s.trim()).filter((s) => DRIVE_URL_RE.test(s));
            const rejected = input.split(/[\n,]+/).map((s) => s.trim()).filter((s) => s && !DRIVE_URL_RE.test(s));
            if (rejected.length > 0 && attachments.length === 0) {
              addMessage(
                botMsg(
                  'Those don\'t look like Google Drive links. Please paste links starting with https://docs.google.com/ or https://drive.google.com/, or press Enter to skip.',
                  { inputHint: 'Paste Google Drive link(s) or press Enter to skip', optional: true }
                )
              );
              break;
            }
          }
          dispatch({ type: 'SET_FORM', payload: { meetingAttachments: attachments } });
          addMessage(
            botMsg(attachments.length > 0
              ? `${attachments.length} attachment(s) added. Creating the calendar invite...`
              : 'No attachments. Creating the calendar invite...'
            )
          );

          // Call createCalendarEvent directly with all collected values to avoid
          // stale closure issues with confirmSlot and async state updates.
          const slotIdx = state.form.selectedSlotIndex;
          // (R2-H3): guard against stale closure — selectedSlotIndex may be null
          // if React batched the dispatches from earlier steps.
          if (slotIdx == null || !state.slots[slotIdx]) {
            addMessage(botMsg('Something went wrong — could not find the selected time slot. Please try again.'));
            break;
          }
          const slot = state.slots[slotIdx];
          dispatch({ type: 'SET_LOADING', payload: true });
          try {
            const result = await createCalendarEvent({
              participants: state.form.participants,
              start: slot.start,
              end: slot.end,
              title: state.form.meetingTitle || 'Meeting',
              description: state.form.meetingDescription || '',
              attachments,
              timeZone: state.timeZone,
            });
            dispatch({ type: 'SET_LOADING', payload: false });
            dispatch({ type: 'SET_STEP', payload: STEPS.DONE });
            const attendeeList = state.form.participants
              .map(({ email, optional }) => optional ? `${email} (optional)` : email)
              .join(', ');
            const safeMeetLink = typeof result.meetLink === 'string' && /^https:\/\//.test(result.meetLink)
              ? result.meetLink : null;
            const safeHtmlLink = typeof result.htmlLink === 'string' && /^https:\/\//.test(result.htmlLink)
              ? result.htmlLink : null;
            addMessage(
              botMsg(
                `Calendar invite created successfully!\n\n**Time:** ${slot.label}\n**Attendees:** ${attendeeList}${attachments.length > 0 ? `\n**Attachments:** ${attachments.length} file(s)` : ''}\n\nAll participants will receive an email invite.${safeMeetLink ? `\n\n**Google Meet link:** ${safeMeetLink}` : ''}`,
                { showCalendarLink: safeHtmlLink, showRestart: true }
              )
            );
          } catch (err) {
            console.error('[MEETING_ATTACHMENTS] create event error:', err);
            dispatch({ type: 'SET_LOADING', payload: false });
            addMessage(botMsg('Failed to create the calendar event. Please try again or contact IT support.'));
          }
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
        const result = await fetchAvailableSlots({
          participants: participants.map((p) => ({ email: p.email, optional: !!p.optional })),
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
        console.error('[fetchAndShowSlots]', err);
        dispatch({ type: 'SET_LOADING', payload: false });
        // (M8): for 400 errors, show the server's actionable message (e.g.
        // "Search window cannot exceed 60 days") so the user can correct input.
        // For other errors, show a generic message to avoid leaking internals.
        if (err.status === 400 && err.serverMessage) {
          dispatch({ type: 'SET_STEP', payload: STEPS.TIME_RANGE });
          const safeMsg = typeof err.serverMessage === 'string'
            ? err.serverMessage.slice(0, 200)
            : 'Invalid input.';
          addMessage(botMsg(`${safeMsg} Please adjust your input and try again.`));
        } else {
          dispatch({ type: 'SET_STEP', payload: STEPS.ERROR });
          addMessage(
            botMsg('Something went wrong while fetching available slots. Please try again or contact IT support.')
          );
        }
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

      // Remove external buttons from the slots message (don't add slot actions there)
      dispatch({
        type: 'UPDATE_LAST_EXTERNAL_MSG',
        payload: { isExternal: false, hideActions: true },
      });
      // Add a new bot message with the appropriate action buttons
      addMessage(
        botMsg(
          isExternal
            ? 'Got it — external participants. You can confirm a time slot to book internally, or draft an email with a booking link for the external participants.'
            : 'Got it — internal only. Ready to book?',
          { showSlotActions: true, isExternal }
        )
      );
    },
    [] // eslint-disable-line
  );

  // ── Confirm a specific slot ──────────────────────────────────────────────────
  const confirmSlot = useCallback(
    async (slotIndex, overrides = {}) => {
      const slot = state.slots[slotIndex];
      dispatch({ type: 'SET_LOADING', payload: true });

      try {
        const result = await createCalendarEvent({
          participants: state.form.participants, // { email, optional }[]
          start: slot.start,
          end: slot.end,
          title: overrides.meetingTitle ?? state.form.meetingTitle ?? 'Meeting',
          description: overrides.meetingDescription ?? state.form.meetingDescription ?? '',
          attachments: overrides.meetingAttachments ?? state.form.meetingAttachments ?? [],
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

  // ── Prompt for meeting subject (entry point for the details flow) ────────────
  const promptMeetingSubject = useCallback(() => {
    dispatch({ type: 'SET_STEP', payload: STEPS.MEETING_SUBJECT });
    addMessage(
      botMsg(
        'What is this meeting about? Enter a subject line, or press Enter to use "Meeting".',
        { inputHint: 'Press Enter to use "Meeting"', optional: true }
      )
    );
  }, []); // eslint-disable-line

  // ── Button: Confirm Time Slot ────────────────────────────────────────────────
  const handleConfirmTimeSlot = useCallback(() => {
    // Only one slot — go straight to subject prompt
    if (state.slots.length === 1) {
      dispatch({ type: 'SET_FORM', payload: { selectedSlotIndex: 0 } });
      promptMeetingSubject();
      return;
    }
    dispatch({ type: 'SET_STEP', payload: STEPS.CONFIRM_WHICH });
    addMessage(
      botMsg(
        `Which time slot would you like to book? Enter the number (1–${state.slots.length}).`,
        { inputHint: 'Enter slot number' }
      )
    );
  }, [state.slots.length, promptMeetingSubject]); // eslint-disable-line

  // ── Button: Draft External Email — first collect recipient email (GAP-4) ──────
  const handleDraftEmail = useCallback(() => {
    dispatch({ type: 'SET_STEP', payload: STEPS.RECIPIENT_EMAIL });
    addMessage(
      botMsg(
        "Who is this booking link for? Enter the recipient's email address so the link is locked to them — only they will be able to confirm the meeting.",
        { inputHint: 'e.g. contact@example.com' }
      )
    );
  }, []); // eslint-disable-line

  // ── Internal: actually generate the booking link once recipient email is set ──
  const generateBookingLink = useCallback(async (recipientEmail) => {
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
        // (GAP-4): pass the intended recipient email so the worker locks the
        // booking link to that specific person.
        recipientEmail,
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
      console.error('[generateBookingLink]', err);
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
            `Please re-enter the date range with the year included (e.g. "Mar 5 ${new Date().getFullYear() + 1} – Mar 10 ${new Date().getFullYear() + 1}").`,
            { inputHint: `e.g. Mar 5 ${new Date().getFullYear() + 1} – Mar 10 ${new Date().getFullYear() + 1}`, optional: true }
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
