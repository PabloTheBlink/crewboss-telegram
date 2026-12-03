export async function telegram(method, body, { token, fetch: fetchImpl = globalThis.fetch, signal } = {}) {
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  let data;
  try { data = await response.json(); }
  catch { throw new Error(`Telegram ${method}: invalid response (${response.status}).`); }
  if (!response.ok || !data.ok) {
    const error = new Error(`Telegram ${method}: ${data.description || `HTTP ${response.status}`}`);
    error.status = response.status;
    throw error;
  }
  return data.result;
}
