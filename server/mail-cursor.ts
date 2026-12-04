export function parseCursor(cursor: string, key: string) {
  try {
    const [scope,date,id] = JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if (scope !== key || typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id) ||
        typeof date !== 'string' || new Date(date).toISOString() !== date) return null;
    return {date:new Date(date),id};
  } catch { return null; }
}
