/**
 * The person's own Claude API key, for Claude Code's `apiKeyHelper`. The desktop app keeps it (apps/desktop keys.rs,
 * moved there from the login keychain), and nothing hands it to a Bridge yet: the terminal Bridge refuses both
 * `bridge api-key …` and `--claude-auth api-key` with `apiKeyNeedsApp`.
 */
export interface ApiKeyStore {
  /** Whether a key is there (never reads the key itself). */
  has: () => Promise<boolean>;
  /** The `apiKeyHelper` command Claude Code runs to get the key. Contains no secret. */
  helper: () => string;
}

export const apiKeyPattern = /^sk-ant-[A-Za-z0-9_-]{20,300}$/;

/** What the terminal Bridge says instead of setting, reading or using an API key. */
export const apiKeyNeedsApp = 'API 金鑰模式現在不能用：Claude API 金鑰改由 Brain Ripple App 保管，終端機版的 Bridge 不能設定、讀取或使用它，App 也沒有設定它的畫面。請改用 Claude 訂閱登入。';
