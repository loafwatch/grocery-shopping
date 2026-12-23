// Log lines with the local date and time (Home Assistant passes its time zone as TZ).

const pad = (n) => String(n).padStart(2, '0');

export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const log = (...a) => console.log(stamp(), '[ocado_basket]', ...a);
