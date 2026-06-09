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
<html lang="pt-BR">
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
            <p style="margin:0;font-size:11px;color:#3a4a5c;">Este email foi gerado automaticamente. Não responda.</p>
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
    console.warn("[email] Gmail não configurado — email não enviado para", to)
    return { sent: false, error: "Gmail não configurado (faltam GMAIL_USER, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET ou GMAIL_REFRESH_TOKEN)" }
  }

  try {
    const dateStr = expiresAt.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" })

    let subject: string
    let html: string
    let text: string

    if (isRenewal) {
      subject = "Sua licença Loki Swords foi renovada"
      html = buildEmailHtml(
        "Licença renovada",
        "Sua licença Loki Swords foi renovada com sucesso. Sua senha permanece a mesma — caso não a lembre, use a opção <strong style=\"color:#dce6f0\">Esqueci a senha</strong> no aplicativo.",
        [
          { label: "TOKEN",      value: token   },
          { label: "VÁLIDA ATÉ", value: dateStr },
        ],
        "Qualquer dúvida, entre em contato com o suporte.",
      )
      text = `Licença renovada\n\nToken: ${token}\nVálida até: ${dateStr}\n\nSua senha permanece a mesma.`
    } else if (password) {
      subject = "Sua licença Loki Swords foi criada"
      html = buildEmailHtml(
        "Bem-vindo ao Loki Swords",
        "Sua licença foi criada. Use as credenciais abaixo para acessar o aplicativo e guarde-as em local seguro.",
        [
          { label: "TOKEN",      value: token    },
          { label: "SENHA",      value: password },
          { label: "VÁLIDA ATÉ", value: dateStr  },
        ],
        "Qualquer dúvida, entre em contato com o suporte.",
      )
      text = `Licença criada\n\nToken: ${token}\nSenha: ${password}\nVálida até: ${dateStr}`
    } else {
      subject = "Nova senha Loki Swords"
      html = buildEmailHtml(
        "Nova senha gerada",
        "Uma nova senha foi gerada para sua licença Loki Swords.",
        [
          { label: "TOKEN",      value: token         },
          { label: "NOVA SENHA", value: password ?? "" },
        ],
        "Qualquer dúvida, entre em contato com o suporte.",
      )
      text = `Nova senha\n\nToken: ${token}\nNova senha: ${password}`
    }

    await createGmailClient().users.messages.send({
      userId: "me",
      requestBody: { raw: buildRawMessage(to, subject, text, html) },
    })

    return { sent: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error("[email] Falha ao enviar para", to, msg)
    return { sent: false, error: msg }
  }
}

export async function sendResetCodeEmail(to: string, code: string): Promise<boolean> {
  if (!isConfigured()) {
    console.warn("[email] Gmail não configurado — código de reset não enviado para", to)
    return false
  }

  try {
    const subject = "Código de verificação Loki Swords"
    const text = [
      "Olá!",
      "",
      "Seu código de verificação para redefinir a senha é:",
      "",
      `  ${code}`,
      "",
      "Este código expira em 15 minutos.",
      "Se você não solicitou a redefinição, ignore este email.",
    ].join("\n")

    await createGmailClient().users.messages.send({
      userId: "me",
      requestBody: { raw: buildRawPlainMessage(to, subject, text) },
    })

    return true
  } catch (err) {
    console.error("[email] Falha ao enviar código de reset para", to, err)
    return false
  }
}
