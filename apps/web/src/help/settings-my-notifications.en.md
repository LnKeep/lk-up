---
title: My notifications
video:
---
Your own choice of what also reaches you on Telegram or by email, and your own calendar link.
Notifications always appear in the app; everyone can use this page.

## What you can do

- Under **On this screen**, switch **Banners in the app** and **Sound and vibration** (see below).
- Under **How this device is reached**, see whether a notification finds this phone or browser when the
  app is closed, and which **Plant Wi-Fi** networks your site names (see below).
- Press **Connect Telegram**, then **Open Telegram** on your phone (or scan the QR code) and tap
  Start; the page shows **Linked** once the chat is connected.
- Telegram connects only from a **private chat** with the bot, because notifications are personal. If you
  open the link in a group, the bot asks you to open a private chat instead, and the link stays valid. A
  link made earlier from a group shows **Needs reconnect** and sends nothing; press **Connect Telegram**
  and tap Start in a private chat.
- Under **What also reaches me**, tick the kinds of notification you want on **Telegram** and by
  **Email**.
- See which address the emails go to; the **Email** boxes stay gray until an admin sets up a mail
  server and your person has an email address.
- **Disconnect Telegram** to stop the messages.
- Press **Open notifications** to see the ones in the app.
- Once Telegram is linked, you can also **write to the bot** (see below).
- Under **Calendar link**, press **Create calendar link** and copy the address into your calendar
  app (“subscribe to calendar”, from a URL).

## On this screen

While the app is open, a new notification shows at once as a **banner** at the top of the screen. Tap it
to open the work order or request; it goes away by itself after a few seconds, by its ✕ or with a swipe.

- **Banners in the app** turns the banners off. The notification still counts on the bell and is in the
  list.
- **Sound and vibration** turns off the short chime, and the vibration on a phone. On an iPhone the
  phone's ring/silent switch mutes the chime; the vibration stays.
- Both switches are for **this screen only**: another phone, another computer or a station keeps its
  own, and both start on. They do not change what reaches you on Telegram or by email.
- A web browser plays the chime only after you have tapped or pressed a key once on the page; until
  then the banner is silent.

## How this device is reached

One line says how a notification reaches **this** phone or browser:

- **Phone: local push on …** the phone is connected to the server on the plant's Wi-Fi (the networks
  named under **Plant Wi-Fi**), so notifications arrive even without internet. **Phone: internet push**:
  they reach the phone through the internet when the app is closed.
- **Phone: in the app only**: the app is open and notifications show as banners; closed, they wait for the
  next sync. **Phone: none**: nothing connects this phone to the server right now.
- **In this browser while it is open**: the page shows banners while it is open and in front.
  **This browser: not connected**: it does not, for example because the page is hidden, the server is
  older or it is still connecting.

On an iPhone a second line says what the connection on the plant's Wi-Fi is doing (see below):

- **Local push: waiting for the plant's Wi-Fi**: the phone is set up and connects as soon as it joins one of
  the networks listed under **Plant Wi-Fi**; away from them it waits.
- **Local push: not available on this build**: this version of the app is not yet allowed by Apple to hold
  that connection with the app closed. Nothing else is affected.

Under these, **Internet push** says what the push relay (see Settings → Notifications) is for this device:

- **Internet push: not set up**: the plant has no push relay, so a notification reaches this device on
  the plant's Wi-Fi and in the app only.
- **Internet push: registered on this device**: the relay works and holds this phone; away from the plant,
  a notification reaches it through the relay. The line above then reads **Phone: internet push**.
- **Internet push: this device is not registered**: the relay works, but this device has not registered
  with it. A web browser never registers; phones do.
- **Internet push: not working**: the relay refuses the server's key. An administrator can fix it under
  Settings → Notifications.
- **Internet push: not available on this build**: on an iPhone, this version of the app is not yet allowed
  by Apple to receive push notifications, so it cannot register with the relay, whatever the plant has set
  up. Nothing else is affected; a later version of the app brings it.

A manager and an administrator also read **Push relay: set** or **not set**; the administrator gets the
link to where it is set.

On an **Android** phone the phone service (see below) holds the connection, so the line reads **local
push** while it runs; on an **iPhone** the connection on the plant's Wi-Fi does (see below). When a push
arrives while the app is open you see it as a notification as well; tap it to open the work order or
request. Under **Plant Wi-Fi** you see the networks an administrator named for your sites in Settings →
Organization → Sites; the lines update by themselves every few seconds.

## Notifications on an Android phone with the app closed

On an Android phone, LineKeeper Up keeps a small service running that holds a connection to your plant's
server, so a new work order or message reaches the phone within a few seconds even when the app is closed
or the screen is locked.

- It starts after you sign in and allow notifications, and shows a quiet notification in the
  notification shade, **LK Up connected to** your plant's name (Android requires it). It says
  **reconnecting** while the server cannot be reached.
- While the app is open in front, the app shows the banner and the service stays silent: you get one
  notice, not two. Tap a notification to open that work order or request.
- Android may stop apps to save battery. The first time, LineKeeper Up asks to be allowed to run in the
  background: answer **Allow**. On Xiaomi, Huawei, OPPO and Samsung phones also set LineKeeper Up to
  "Autostart" or "No restrictions" in the phone's battery or app settings.
- It works on any network where the phone can reach the server: the plant's Wi-Fi, or a VPN. Away from
  the plant it waits and tries again by itself.
- Signing out stops it. A phone that was not opened for 30 days is signed out by the server and the
  service stops until you open the app and sign in.
- If the line says **in the app only** on your Android phone, open the app once, and check that
  notifications are allowed for LineKeeper Up in the phone's settings.

## Notifications on an iPhone with the app closed

On an iPhone, LineKeeper Up reaches you with the app closed in two ways.

- **On the plant's Wi-Fi:** when the phone joins a Wi-Fi network an administrator named for your site
  (Settings → Organization → Sites), it keeps a connection to your plant's server, even with the app closed
  or the phone locked and without internet, and a new work order or message arrives within a few seconds.
  The line reads **Phone: local push on …**. Away from those networks the connection waits and starts again
  by itself when the phone is back.
- **Elsewhere:** notifications come through Apple's push service, once the plant has set up the push relay
  (Settings → Notifications) and this version of the app is allowed by Apple to receive them; the line then
  reads **Phone: internet push**.
- While the app is open in front, the app shows the banner and the connection stays silent: you get one
  notice, not two. Tap a notification to open that work order or request.
- It starts after you sign in and allow notifications. Signing out stops it and removes it from the phone.
- **Not available on this build** means this version of the app is not yet allowed by Apple to do that
  (**Local push** for the plant's Wi-Fi, **Internet push** for Apple's service). Nothing else is affected:
  notifications still show in the app, and on Telegram or by email as you chose.

## Reminders on the phone

In the iPhone app, the phone also sets reminders for the work you are responsible for, so they ring even in
airplane mode or with no connection to the server. For each work order assigned to you (or to your team
with no one named yet) and each preventive maintenance date of a schedule assigned to you, the phone rings
at **8:00 on the due day**, plant time, with the title and the machine; a due date that has a time of day
also rings **one hour before**. Tap one to open the work order or the schedule.

- The reminders are made again each time the app syncs, and when it opens: work that is done, given to
  someone else or moved loses its old reminder, and a new one takes its place. Only the next 14 days (the
  nearest 60 reminders) are set, so a phone that stays offline for more than two weeks goes quiet until the
  app syncs again.
- A reminder is not set for a time that has already passed. Work that is late is announced by the server at
  7:00 when the phone is online.
- Allow notifications for LineKeeper Up when the phone asks; without that permission nothing is set. With
  **Sound and vibration** off (see above), reminders arrive without a sound. A change of that switch applies
  at the next sync.
- If you sign out, or someone else signs in on the phone, your reminders are taken away. A station tablet
  sets none.

## Write to the bot

In the Telegram chat you linked, the bot also listens. It does what you ask as you, with your own role
and sites, and answers in your language.

- **Report a problem:** send a machine code with a few words and, if you like, a photo, for example
  `A-0042 belt is slipping`. The bot answers with the request number and a link.
- **Comment:** reply to a notification about a work order (or a request) with your text or a photo.
- **Finish your work order:** reply `done` or ✅ to the notification of a work order assigned to you.
- **No machine in the message:** the bot asks which machine and shows your last machines as buttons;
  you can also just send the code.
- The bot refuses what your role does not allow, a machine you cannot see and photos that are too
  large or not images. Group chats are ignored. Send `/help` to see this list in the chat.

## Calendar link

Your calendar app then shows, as all-day items for the next 90 days, the work orders assigned to
you that are still open and your planned preventive maintenance. Work that is done disappears on the
next refresh; a planned maintenance date turns into its work order without showing twice. The
calendar shows only titles, the machine, the priority and the status, never costs or notes.

- The address is shown **once**. Later the page only says that the link is on, since when and when a
  calendar last read it. **Make a new link** gives a new address and stops the old one;
  **Turn off the link** ends it. Do it if the address was shared by mistake.
- Anyone who has the address can read your list, so treat it like a password.
- Your calendar app must be able to reach the server. An app on your own phone or computer (such as
  Apple Calendar or Thunderbird) reads it over the plant network; a web calendar that fetches from
  the internet, like Google Calendar, cannot reach a plant-network address. A phone must trust the
  server's certificate, the same as for the app.
- Calendar apps refresh by themselves, often only every few hours.

**Tip:** the Telegram link works once and only for a short time; if it expires, press **Connect
Telegram** again.
