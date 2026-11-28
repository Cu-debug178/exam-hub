import { getAuthUser, json, sessionCookieHeader } from "../../_auth.js";

export async function onRequestPost({ request, env }) {
  const user = await getAuthUser(request, env);
  if (user && env && env.DB) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(user.token).run();
  }
  return json({ ok: true }, 200, {
    "set-cookie": sessionCookieHeader("", 0),
  });
}
