import { getPrisma } from "@mca/db";
import { TELEGRAM_EVENTS, telegramConfig } from "@/server/telegram";
import {
  catchUpTelegram,
  findTelegramChats,
  removeTelegramChat,
  saveTelegramChat,
  saveTelegramToken,
  testTelegramChat,
} from "./telegramActions";

const DEFAULT_EVENTS = ["new_deal", "offer", "decline", "funded", "failures"];

/**
 * Deal updates in Telegram: one bot (from BotFather), any number of chats (your own, a group
 * with the team or with friends), each with its own events and a "hide names" switch.
 */
export async function TelegramSection({
  tenantId,
  canEdit,
  flash,
}: {
  tenantId: string;
  canEdit: boolean;
  flash: { ok?: string; error?: string; found?: string };
}) {
  const tenant = await getPrisma().tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const cfg = telegramConfig(tenant.settings);
  let found: { id: string; title: string; type: string }[] = [];
  try {
    found = flash.found ? (JSON.parse(flash.found) as typeof found) : [];
  } catch {
    found = [];
  }
  return (
    <section className="panel" id="telegram">
      <h2>Telegram updates</h2>
      <p className="small muted">
        Deal updates (new deal, offer, decline, funded…) posted to Telegram: to you, to a group with
        the team, or to a group with friends with merchant names hidden. Several chats are fine,
        each with its own events.
      </p>
      {flash.ok ? <p className="notice ok">{flash.ok}</p> : null}
      {flash.error ? <p className="notice error">{flash.error}</p> : null}

      <h3>1. The bot</h3>
      {cfg.token ? (
        <p className="small ok">Bot connected.</p>
      ) : (
        <p className="small muted">
          In Telegram, talk to <strong>@BotFather</strong>, send <code>/newbot</code>, give it a
          name, and paste the token it answers with here. One bot serves every chat.
        </p>
      )}
      {canEdit ? (
        <form action={saveTelegramToken} className="row">
          <input
            name="token"
            placeholder={
              cfg.token
                ? "Paste a new token to replace it (empty removes the bot)"
                : "123456789:AA…"
            }
            autoComplete="off"
            size={48}
          />
          <button type="submit">{cfg.token ? "Replace token" : "Connect bot"}</button>
        </form>
      ) : null}

      <h3>2. The chats</h3>
      {cfg.chats.length === 0 ? <p className="empty">No chats yet.</p> : null}
      {cfg.chats.map((c) => (
        <details key={c.id} className="rule">
          <summary>
            <strong>{c.label}</strong>{" "}
            <span className="small muted">
              · {c.hideNames ? "names hidden" : "full details"} ·{" "}
              {c.events.length
                ? c.events.map((e) => TELEGRAM_EVENTS.find(([k]) => k === e)?.[1] ?? e).join(", ")
                : "nothing ticked"}
            </span>
          </summary>
          {canEdit ? (
            <ChatForm
              chat={{ id: c.id, label: c.label, hideNames: c.hideNames, events: c.events }}
              buttonLabel="Save"
            />
          ) : null}
        </details>
      ))}

      {canEdit && cfg.token && cfg.chats.length ? (
        <form action={catchUpTelegram} className="row small">
          <span className="muted">Catch up: post what the chats subscribe to from the last</span>
          <input name="days" inputMode="numeric" defaultValue={3} size={2} aria-label="Days" />
          <span className="muted">days</span>
          <button type="submit">Post them</button>
        </form>
      ) : null}
      {canEdit && cfg.token ? (
        <>
          <h3>3. Add a chat</h3>
          <p className="small muted">
            In Telegram, open the bot and press <strong>Start</strong> (for your own updates), or
            add the bot to a group and send{" "}
            <code>
              /start@{"<"}bot name{">"}
            </code>{" "}
            in it (a bot in a group only sees commands and mentions). Telegram keeps these for 24
            hours. Then:
          </p>
          <form action={findTelegramChats}>
            <button type="submit">Look for chats that wrote to the bot</button>
          </form>
          <details className="rule">
            <summary className="small muted">Or type the chat id yourself</summary>
            <p className="small muted">
              A group&apos;s id is a negative number (for example -5461269297); your own chat&apos;s
              is positive. Any bot that shows ids, such as @userinfobot, tells you yours.
            </p>
            <ChatForm
              chat={{ id: "", label: "", hideNames: false, events: DEFAULT_EVENTS }}
              buttonLabel="Add this chat"
              editableId
            />
          </details>
          {found.map((f) => (
            <details key={f.id} className="rule" open>
              <summary>
                <strong>{f.title}</strong> <span className="small muted">· {f.type}</span>
              </summary>
              <ChatForm
                chat={{ id: f.id, label: f.title, hideNames: false, events: DEFAULT_EVENTS }}
                buttonLabel="Add this chat"
              />
            </details>
          ))}
        </>
      ) : null}
    </section>
  );
}

function ChatForm({
  chat,
  buttonLabel,
  editableId = false,
}: {
  chat: { id: string; label: string; hideNames: boolean; events: readonly string[] };
  buttonLabel: string;
  /** The chat id typed by hand instead of picked from Telegram's list. */
  editableId?: boolean;
}) {
  return (
    <form action={saveTelegramChat} className="stack small">
      {editableId ? null : <input type="hidden" name="chatId" value={chat.id} />}
      <div className="row">
        {editableId ? (
          <label className="field">
            Chat id
            <input name="chatId" inputMode="numeric" placeholder="-5461269297" required />
          </label>
        ) : null}
        <label className="field">
          Name
          <input name="label" defaultValue={chat.label} />
        </label>
        <label className="check">
          <input type="checkbox" name="hideNames" value="yes" defaultChecked={chat.hideNames} />
          Hide merchant names and amounts (for people outside the team)
        </label>
      </div>
      <fieldset>
        <legend>Send</legend>
        <div className="row">
          {TELEGRAM_EVENTS.map(([k, label]) => (
            <label key={k} className="check">
              <input
                type="checkbox"
                name="events"
                value={k}
                defaultChecked={chat.events.includes(k)}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <p className="row">
        <button type="submit" className="primary">
          {buttonLabel}
        </button>
        <button type="submit" formAction={testTelegramChat}>
          Send a test message
        </button>
        <button type="submit" formAction={removeTelegramChat} className="muted">
          Remove
        </button>
      </p>
    </form>
  );
}
