import { google } from "googleapis"

function createGmailClient() {
  const auth = new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
  )
  auth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN })
  return google.gmail({ version: "v1", auth })
}

function isConfigured(): boolean {
  return !!(process.env.GMAIL_USER && process.env.GMAIL_CLIENT_ID && process.env.GMAIL_CLIENT_SECRET && process.env.GMAIL_REFRESH_TOKEN)
}

function buildRawMessage(to: string, subject: string, text: string, html: string): string {
  const boundary = "----=_Part_0_boundary"
  const lines = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(text).toString("base64"),
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(html).toString("base64"),
    "",
    `--${boundary}--`,
  ]
  return Buffer.from(lines.join("\r\n")).toString("base64url")
}

function buildRawPlainMessage(to: string, subject: string, text: string): string {
  const lines = [
    `From: ${process.env.GMAIL_USER}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(text).toString("base64"),
  ]
  return Buffer.from(lines.join("\r\n")).toString("base64url")
}

// ── HTML template ────────────────────────────────────────────────────────────

type EmailBlock = { label: string; value: string }

export function buildEmailHtml(title: string, body: string, blocks: EmailBlock[], footer: string): string {
  const rows = blocks
    .map(
      (b) => `
      <tr>
        <td style="padding:6px 0;color:#6e849a;font-size:12px;font-family:monospace;white-space:nowrap;">${b.label}</td>
        <td style="padding:6px 0 6px 16px;color:#dce6f0;font-size:13px;font-family:monospace;word-break:break-all;">${b.value}</td>
      </tr>`,
    )
    .join("")

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0d1117;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d1117;padding:40px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">

        <!-- header -->
        <tr>
          <td style="padding-bottom:8px;">
            <span style="font-size:11px;font-weight:600;letter-spacing:2px;color:#c99a18;text-transform:uppercase;font-family:monospace;">Loki Swords</span>
          </td>
        </tr>

        <!-- card -->
        <tr>
          <td style="background:#161d2b;border:1px solid #1e2a3a;border-radius:4px;padding:32px 28px;">

            <h2 style="margin:0 0 16px;font-size:18px;font-weight:600;color:#dce6f0;line-height:1.3;">${title}</h2>
            <p style="margin:0 0 24px;font-size:14px;color:#6e849a;line-height:1.6;">${body}</p>

            <!-- credentials block -->
            <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d1117;border:1px solid #1e2a3a;border-radius:4px;padding:16px 20px;margin-bottom:24px;">
              <tr><td>
                <table width="100%" cellpadding="0" cellspacing="0">${rows}</table>
              </td></tr>
            </table>

            <p style="margin:0;font-size:13px;color:#6e849a;line-height:1.6;">${footer}</p>

          </td>
        </tr>

        <!-- footer -->
        <tr>
          <td style="padding-top:20px;text-align:center;">
            <p style="margin:0;font-size:11px;color:#3a4a5c;">This email was generated automatically. Please do not reply.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`
}

// ── Send functions ────────────────────────────────────────────────────────────

export async function sendLicenseEmail(
  to: string,
  token: string,
  expiresAt: Date,
  isRenewal = false,
  password?: string,
): Promise<{ sent: boolean; error?: string }> {
  if (!isConfigured()) {
    console.warn("[email] Gmail not configured — email not sent to", to)
    return { sent: false, error: "Gmail not configured (missing GMAIL_USER, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET or GMAIL_REFRESH_TOKEN)" }
  }

  try {
    const dateStr = expiresAt.toLocaleDateString("en-US", { day: "2-digit", month: "2-digit", year: "numeric" })

    let subject: string
    let html: string
    let text: string

    if (isRenewal) {
      subject = "Your Loki Swords license has been renewed"
      html = buildEmailHtml(
        "License renewed",
        "Your Loki Swords license has been successfully renewed. Your password remains the same — if you don't remember it, use the <strong style=\"color:#dce6f0\">Forgot password</strong> option in the app.",
        [
          { label: "TOKEN",      value: token   },
          { label: "VALID UNTIL", value: dateStr },
        ],
        "If you have any questions, please contact support.",
      )
      text = `License renewed\n\nToken: ${token}\nValid until: ${dateStr}\n\nYour password remains the same.`
    } else if (password) {
      subject = "Your Loki Swords license has been created"
      html = buildEmailHtml(
        "Welcome to Loki Swords",
        "Your license has been created. Use the credentials below to access the app and keep them in a safe place.",
        [
          { label: "TOKEN",       value: token    },
          { label: "PASSWORD",    value: password },
          { label: "VALID UNTIL", value: dateStr  },
        ],
        "If you have any questions, please contact support.",
      )
      text = `License created\n\nToken: ${token}\nPassword: ${password}\nValid until: ${dateStr}`
    } else {
      subject = "New Loki Swords password"
      html = buildEmailHtml(
        "New password generated",
        "A new password has been generated for your Loki Swords license.",
        [
          { label: "TOKEN",        value: token         },
          { label: "NEW PASSWORD", value: password ?? "" },
        ],
        "If you have any questions, please contact support.",
      )
      text = `New password\n\nToken: ${token}\nNew password: ${password}`
    }

    await createGmailClient().users.messages.send({
      userId: "me",
      requestBody: { raw: buildRawMessage(to, subject, text, html) },
    })

    return { sent: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error("[email] Failed to send to", to, msg)
    return { sent: false, error: msg }
  }
}

export async function sendResetCodeEmail(to: string, code: string): Promise<boolean> {
  if (!isConfigured()) {
    console.warn("[email] Gmail not configured — reset code not sent to", to)
    return false
  }

  try {
    const subject = "Loki Swords verification code"
    const text = [
      "Hello!",
      "",
      "Your verification code to reset your password is:",
      "",
      `  ${code}`,
      "",
      "This code expires in 15 minutes.",
      "If you did not request a password reset, please ignore this email.",
    ].join("\n")

    await createGmailClient().users.messages.send({
      userId: "me",
      requestBody: { raw: buildRawPlainMessage(to, subject, text) },
    })

    return true
  } catch (err) {
    console.error("[email] Failed to send reset code to", to, err)
    return false
  }
}
