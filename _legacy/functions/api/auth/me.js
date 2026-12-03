import { getAuthUser, json } from "../../_auth.js";

export async function onRequestGet({ request, env }) {
  const user = await getAuthUser(request, env);
  if (!user) return json({ user: null }, 200);
  return json(
    {
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role || "user",
      },
    },
    200
  );
}
