---
title: Notification settings
video:
---
The channels the server sends notifications through, besides the app itself. For admins.

## What you can do

- Set up a **Telegram bot**: create it with @BotFather in Telegram, paste its token in **Bot
  token** and press **Turn on Telegram**. The server needs internet for this.
- **Replace** the token or **Turn off Telegram**; links people made keep working with the next
  bot.
- Set up **Email (SMTP)** with your plant's mail server (host, port, security, user, password,
  from address) and press **Turn on email**.
- **Send a test message** to your own email address to check the settings, and see the last send,
  last error and queue.
- **Turn off email** at any time; notifications in the app are not affected.
- Connect a **Push relay**: paste the relay's address in **Relay address** and its key in **Relay key**,
  and press **Save**. The server asks the relay whether it accepts the key before it keeps anything.
- Press **Test** to ask the relay again: the answer lists the phone platforms it can push to, or says
  that the key is refused or the relay cannot be reached.
- Press **Remove** to forget the relay. The phones that registered stay registered; they receive
  notifications again when a relay is set.

## The push relay

Out of the plant's Wi-Fi, a phone cannot hold a connection to your server, so a notification would wait
for the next sync. A push relay closes the gap: when a phone is not connected to the server, or does not
confirm a notification within 10 seconds, the server hands the notification to the relay, and the relay
passes it to Apple or Google, who bring it to the phone. A phone that is connected gets the notification
from the server alone, so nobody gets it twice.

- **The relay holds the Apple and Google keys**, not your server. Whoever runs the relay gives your
  plant a **key** that looks like `lkrelay_…`. The server keeps it and never shows it again; the page
  shows only its **Key id**, the address and **how many phones are registered**.
- **A plant without a relay has local push only**: notifications reach phones on the plant's Wi-Fi and in
  the app. Nothing else in LineKeeper Up depends on the relay.
- The text of a notification (title and line) passes through the relay and Apple or Google on its way to
  a phone outside the plant. Nothing else leaves the plant, and the relay stores nothing.
- If the relay later refuses the key, the badge reads **Not working: the relay refuses the key** and
  nothing is sent through it; ask whoever runs the relay for a new key and **Save** it.
- The address starts with `https://`. Setting and removing the relay appears in the audit log
  (Settings → Security) without the key.

**Tip:** each person then chooses what reaches them in
[My notifications](/settings/my-notifications); a person without an email address gets no email.
