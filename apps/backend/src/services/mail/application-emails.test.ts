import nodemailer from "nodemailer";
import { expect, test } from "vitest";

import { renderApplicationActionEmail, renderApprovalRequestEmail } from "./application-emails.js";
import { SmtpMailSender } from "./mail-sender.js";

const ACTION = {
  applicationName: "Stale tickets",
  subject: "Tickets need attention",
  message: "Please look at the report.\nThank you.",
  rowCount: 3,
  referenceTime: new Date("2026-12-20T06:00:00Z")
};
const RECIPIENT = { to: "max@example.test", organization: "Acme" };

test("an action email holds the approved text, the row count and the report time", () => {
  const mail = renderApplicationActionEmail(ACTION, RECIPIENT);
  expect(mail).toMatchObject({ to: "max@example.test", subject: "Acme: Tickets need attention" });
  expect(mail.text).toContain("Please look at the report.\nThank you.");
  expect(mail.text).toContain("Application: Stale tickets");
  expect(mail.text).toContain("Result: 3 rows");
  expect(mail.html).toContain("Please look at the report.<br>Thank you.");
  expect(renderApplicationActionEmail({ ...ACTION, rowCount: 1 }, RECIPIENT).text).toContain("Result: 1 row\n");
});

test("release and organization text cannot inject HTML or headers", () => {
  const mail = renderApplicationActionEmail(
    { ...ACTION, subject: "Hi\r\nBcc: x@example.test", message: "<script>alert(1)</script>", applicationName: "<b>x</b>" },
    { ...RECIPIENT, organization: "Evil\r\nBcc: y@example.test" }
  );
  expect(mail.subject).not.toMatch(/[\r\n]/);
  expect(mail.html).not.toContain("<script>");
  expect(mail.html).not.toContain("<b>");
});

test("an approval notice names no application and has no link", () => {
  const mail = renderApprovalRequestEmail(RECIPIENT);
  expect(mail.subject).toBe("Acme: An application action waits for your approval");
  expect(mail.html).not.toContain("<a ");
});

test("the sender uses a fixed Message-ID when the message has one", async () => {
  const transport = nodemailer.createTransport({ jsonTransport: true });
  const sent: Array<string | undefined> = [];
  const sender = new SmtpMailSender(
    { host: "unused", port: 465, secure: true, requireTLS: false },
    { name: "Cogniplane", address: "no-reply@example.test" },
    {
      sendMail: async (options: { messageId?: string }) => {
        sent.push(options.messageId);
        return transport.sendMail(options);
      },
      close: () => transport.close()
    } as never
  );
  const mail = renderApplicationActionEmail(ACTION, RECIPIENT);
  await sender.send({ ...mail, messageIdKey: "abc123" });
  await sender.send({ ...mail, messageIdKey: "bad\r\nX: 1" });
  await sender.send(mail);
  expect(sent).toEqual(["<abc123@example.test>", undefined, undefined]);
});
