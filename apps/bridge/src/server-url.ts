
const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];

export const isLoopback = (url: URL) => loopbackHosts.includes(url.hostname);

function origin(value: string, flag: '--api' | '--web'): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(flag + ' 要是完整網址，例如 https://brain.bell-tech.com。'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || value.trim() !== value) {
    throw new Error(flag + ' 只能是網址的來源（例如 https://brain.bell-tech.com），不能有帳號、路徑或參數。');
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopback(url)) return url;
  throw new Error(flag + ' 必須是 https；只有本機（localhost）可以用 http。');
}

/** The API and web origins from --api and --web. Without --web: the API's origin on a server, the local Vite
 *  port (WEB_PORT, default 5173) on this machine. */
export function serverOrigins(apiArg: string, webArg: string | undefined, webPort = '5173'): { api: URL; web: URL } {
  const api = origin(apiArg, '--api');
  const web = webArg !== undefined ? origin(webArg, '--web') : isLoopback(api) ? new URL('http://localhost:' + webPort) : api;
  if (isLoopback(api) !== isLoopback(web)) throw new Error('--api 和 --web 要同在本機，或同在伺服器。');
  return { api, web };
}
