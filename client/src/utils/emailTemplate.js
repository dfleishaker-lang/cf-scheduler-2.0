/**
 * Build a Gmail web compose URL that opens in the browser (not the Mac mail app).
 *
 * Strategy: use Gmail's ?extsrc=mailto&url=<encoded-mailto> endpoint.
 * This opens Gmail in the browser with the compose window pre-filled,
 * and Gmail auto-linkifies bare URLs in the body so the booking link
 * is clickable in the sent email.
 */
export function buildGmailMailtoWithLink({ bookingUrl, durationMins, organizerName = 'the team', participants = [], organizerEmail = '' }) {
  const body =
`Hi [Customer Name],

I hope this message finds you well. I'd like to schedule some time to connect with you.

Please use the link below to view available times (${durationMins} minutes each) and select the one that works best for you. A calendar invite will be sent to you automatically once you confirm.

${bookingUrl}

Looking forward to speaking with you.

Best regards,
${organizerName}`;

  // Populate To: with all participants except the organizer (who is the sender)
  const toAddresses = participants
    .filter((email) => email.toLowerCase() !== organizerEmail.toLowerCase())
    .join(',');

  // Build a mailto: URI, then double-encode it for the extsrc parameter
  const mailtoUri = `mailto:${encodeURIComponent(toAddresses)}?subject=${encodeURIComponent('Meeting Request \u2013 Please Select a Time')}&body=${encodeURIComponent(body)}`;

  return `https://mail.google.com/mail/?extsrc=mailto&url=${encodeURIComponent(mailtoUri)}`;
}

/**
 * Build a plain text email draft shown in the UI preview card.
 * The booking URL is shown as plain text here since it's just a preview —
 * the actual Gmail compose window will have it as a clickable link.
 */
export function buildEmailDraftWithLink({ bookingUrl, durationMins, organizerName = 'the team' }) {
  return `Subject: Meeting Request – Please Select a Time

Hi [Customer Name],

I hope this message finds you well. I'd like to schedule some time to connect with you.

Please click the link below to view available times (${durationMins} minutes each) and select the one that works best for you. A calendar invite will be sent to you automatically once you confirm.

👉 Select a Meeting Time: ${bookingUrl}

Looking forward to speaking with you.

Best regards,
${organizerName}`;
}
