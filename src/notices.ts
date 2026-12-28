// The emails we send, through Resend's HTTP API: short notices to ourselves, and one automatic answer to a visitor who
// left an email. A notice never has a visitor's message or email in it: a copy in a mailbox would outlive the 90 days
// after which we delete them.
import { logOnce } from "./log.js";

const RESEND_URL = "https://api.resend.com/emails";
const FROM = "Pass or Flag <hello@passorflag.com>";

// Always the same, word for word. Anybody can type a stranger's email into the form, so nothing a visitor typed may
// ever be in here.
const ANSWER_SUBJECT = "We got your message";
const ANSWER_TEXT = `Hi,

Thank you for writing to Pass or Flag. We got your message, and we read all of them. If yours needs an answer, we'll reply from this address.

You didn't write to us? Then somebody typed your email by mistake, and you can ignore this one.

Pass or Flag
https://passorflag.com`;

// Tests make this short.
export const noticeTiming = { timeoutMs: 5_000 };

type Mail = { to: string[]; subject: string; text: string; headers?: Record<string, string> };

// Never throws and never tries twice; returns whether Resend took the mail. what is only for the log.
async function sendMail(key: string, what: string, mail: Mail): Promise<boolean> {
  try {
    const response = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, ...mail }),
      redirect: "error",
      signal: AbortSignal.timeout(noticeTiming.timeoutMs),
    });
    await response.body?.cancel();
    // Only the status: Resend's own message can name the address.
    if (!response.ok) console.error(`Resend refused ${what} (${response.status}).`);
    return response.ok;
  } catch (err) {
    const timedOut = (err as Error | undefined)?.name === "TimeoutError";
    console.error(`Resend didn't take ${what}: ${timedOut ? "timeout" : "network error"}.`);
    return false;
  }
}

export async function sendNotice(subject: string, text: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY?.trim();
  const to = process.env.FEEDBACK_TO?.trim();
  if (!key || !to) {
    logOnce("No notices are sent: RESEND_API_KEY or FEEDBACK_TO is not set. Messages are still saved.");
    return false;
  }
  return sendMail(key, "a notice", { to: [to], subject, text });
}

// Who may get one is decided in src/feedback.ts.
export async function sendAutomaticAnswer(to: string): Promise<void> {
  const key = process.env.RESEND_API_KEY?.trim();
  if (!key) {
    logOnce("No automatic answers are sent: RESEND_API_KEY is not set. Messages are still saved.");
    return;
  }
  // The header keeps out-of-office mails from answering it.
  await sendMail(key, "an automatic answer", { to: [to], subject: ANSWER_SUBJECT, text: ANSWER_TEXT, headers: { "Auto-Submitted": "auto-replied" } });
}
