import jwt from "jsonwebtoken";

interface ContaServico {
  project_id: string;
  client_email: string;
  private_key: string;
}

let contaCache: ContaServico | null | undefined;
let tokenCache: { token: string; expiraEm: number } | null = null;

function lerContaServico(): ContaServico | null {
  if (contaCache !== undefined) return contaCache;
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  contaCache = null;
  if (!raw) return null;
  try {
    const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const c = JSON.parse(json);
    if (c.project_id && c.client_email && c.private_key) {
      contaCache = {
        project_id: c.project_id,
        client_email: c.client_email,
        private_key: String(c.private_key).replace(/\\n/g, "\n"),
      };
    } else {
      console.error("[FCM v1] FIREBASE_SERVICE_ACCOUNT sem project_id/client_email/private_key");
    }
  } catch (err) {
    console.error("[FCM v1] FIREBASE_SERVICE_ACCOUNT inválido:", (err as Error).message);
  }
  return contaCache;
}

export function fcmV1Configurado(): boolean {
  return !!lerContaServico();
}

async function tokenDeAcesso(conta: ContaServico): Promise<string> {
  const agora = Math.floor(Date.now() / 1000);
  if (tokenCache && tokenCache.expiraEm - 60 > agora) return tokenCache.token;
  const assertion = jwt.sign(
    {
      iss: conta.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: agora,
      exp: agora + 3600,
    },
    conta.private_key,
    { algorithm: "RS256" },
  );
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  const data = (await resp.json()) as any;
  if (!resp.ok || !data.access_token) {
    throw new Error(`token OAuth recusado (${resp.status}): ${data.error_description || data.error || ""}`);
  }
  tokenCache = { token: data.access_token, expiraEm: agora + Number(data.expires_in || 3600) };
  return tokenCache.token;
}

export async function enviarFcmV1(
  fcmToken: string,
  title: string,
  body: string,
  data: Record<string, string> = {},
  canal = "corrida_channel",
): Promise<void> {
  const conta = lerContaServico();
  if (!conta || !fcmToken) return;
  try {
    const accessToken = await tokenDeAcesso(conta);
    const dados: Record<string, string> = {};
    for (const [k, v] of Object.entries(data)) if (v !== undefined && v !== null) dados[k] = String(v);
    const message = {
      token: fcmToken,
      notification: { title, body },
      android: {
        priority: "HIGH",
        notification: {
          channel_id: canal,
          // Android 7 não tem canais: o som vem deste campo (arquivo em res/raw).
          sound: canal === "chamada_corrida" ? "chamada_corrida" : "default",
          default_vibrate_timings: false,
          vibrate_timings: ["0s", "0.5s", "0.3s", "0.5s", "0.3s", "0.5s"],
          notification_priority: "PRIORITY_MAX",
          visibility: "PUBLIC",
        },
      },
      apns: {
        headers: { "apns-priority": "10" },
        payload: { aps: { sound: "default", badge: 1, "content-available": 1 } },
      },
      data: dados,
    };
    const resp = await fetch(
      `https://fcm.googleapis.com/v1/projects/${conta.project_id}/messages:send`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ message }),
      },
    );
    const result = (await resp.json().catch(() => ({}))) as any;
    if (!resp.ok) console.error("FCM v1 send error:", resp.status, JSON.stringify(result.error || result));
    else console.log("FCM v1 sent ok:", result.name);
  } catch (err) {
    console.error("FCM v1 send exception:", (err as Error).message);
  }
}
