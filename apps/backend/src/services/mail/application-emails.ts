import type { OutgoingMail } from "./mail-sender.js";
import { escapeHtml, formatWhen, headerSafe } from "./security-notices.js";

// The texts of the two application emails (docs/architecture/email.md):
// - the external action of a governed application: the text of the approved
//   release, the row count and the report time. It never holds report rows;
// - the notice that an action waits for an approval. It names no application,
//   because one notice can stand for several requests.
// Neither has a link: the reader opens Cogniplane.

export type ApplicationActionMail = {
  applicationName: string;
  subject: string;
  message: string;
  rowCount: number;
  referenceTime: Date;
};

type Recipient = { to: string; organization: string };

function render(input: { to: string; subject: string; paragraphs: string[]; footer: string }): OutgoingMail {
  const html = [
    "<!doctype html>",
    '<html><body style="font-family: Arial, Helvetica, sans-serif; font-size: 15px; line-height: 1.5; color: #1f2328;">',
    ...input.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\r?\n/g, "<br>")}</p>`),
    `<p style="color: #59636e; font-size: 13px;">${escapeHtml(input.footer)}</p>`,
    "</body></html>"
  ].join("\n");
  return {
    to: input.to,
    subject: input.subject,
    text: `${[...input.paragraphs, input.footer].join("\n\n")}\n`,
    html
  };
}

export function renderApplicationActionEmail(action: ApplicationActionMail, recipient: Recipient): OutgoingMail {
  const organization = headerSafe(recipient.organization) || "Cogniplane";
  const application = headerSafe(action.applicationName, 120) || "(no name)";
  const rows = action.rowCount === 1 ? "1 row" : `${action.rowCount} rows`;
  return render({
    to: recipient.to,
    subject: `${organization}: ${headerSafe(action.subject, 150)}`,
    paragraphs: [
      ...(action.message ? [action.message] : []),
      `Application: ${application}\nReport time: ${formatWhen(action.referenceTime)}\nResult: ${rows}`,
      "To read the report, open Applications in Cogniplane."
    ],
    footer: "This is an automatic message from an application of your organization in Cogniplane. Do not reply to it."
  });
}

export function renderApprovalRequestEmail(recipient: Recipient): OutgoingMail {
  const organization = headerSafe(recipient.organization) || "Cogniplane";
  return render({
    to: recipient.to,
    subject: `${organization}: An application action waits for your approval`,
    paragraphs: [
      `At least one action of an application of ${organization} waits for the approval of an owner or an admin.`,
      "Open Applications in Cogniplane, then Approvals, to read each request and its deadline.",
      "Without an approval before the deadline, the action is not done."
    ],
    footer: "This is an automatic message from Cogniplane. Do not reply to it."
  });
}
