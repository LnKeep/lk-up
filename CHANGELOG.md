# Changelog

What changed in each version of LineKeeper Up, in plain words: what a plant notices. Newest first.
The app shows the same list under Settings → About → What's new. Since 0.13.0 releases ship the
Mac server and the iPhone app; since 0.18.2 also the Windows server (an installer, code-signed by LineKeeper LLC since 0.22.0).
The Linux server joins with the version after 0.23.1.

## 0.24.0 — 2026-12-27

- Android: a smaller app (its code is optimised); it can be installed on tablets and Chromebooks that
  have no portrait screen, and the header and tabs reach the screen's edges the same way on every Android version.
- Fixed: a server that was installed but not set up within 30 days no longer keeps a dead first invite: at its next
  start it writes a new first administrator invite (shown by the installer and read by the Assistant).
- Fixed: **Check for updates** opens the download page on lnkeep.tech, in the web app and in the Mac app; before, it opened
  a page that plants could not see.
- The **Updates** tab of the LineKeeper Up Assistant on Windows has **Open the download page**.
- Fixed: the server follows a change of network by itself: on another Wi-Fi or with a new address, the address list, the plant QR, the
  links in messages and the certificate are right within seconds. Before, they kept the old address until the server was restarted.
- LineKeeper Up runs on Linux: the same server as on the Mac and Windows, on a 64-bit Intel or AMD PC or server with Debian 12, Ubuntu 22.04 or
  newer. Two packages install with one `apt` command: the server, a service that starts with the PC, and the LineKeeper Up
  Assistant for a PC with a desktop. Other distributions with systemd get an archive with an install script. The install trusts the
  server's certificate on that PC, opens port 8420 when a firewall is active and shows the first administrator invite. An update keeps
  the data, and an uninstall never deletes it.
- The LineKeeper Up Assistant on Linux is the one Windows has: the lamp in the tray, the eight setup steps, people and their
  devices, the plant QR, backups and the folder for the automatic copies, in English and Spanish. **Read the first invite** signs it in after one
  system prompt. It can also stop the service and show the server's log.
  After a server is reinstalled on purpose with fresh data, **Forget this server…** lets the Assistant connect to the new one, and
  an Assistant started with an invite does it by itself. In the first minutes after the PC starts, a stopped service is explained
  as a server that is still starting.
- A Linux server without a desktop is set up in the terminal: `sudo lkup setup` asks the same eight steps and draws the technician's QR
  there; `sudo lkup setup --check` shows which steps are done.

## 0.23.1 — 2026-11-22

- A meter reading from a LineKeeper On device now says which device took it («LineKeeper device Hall Pi»), on the meter page,
  the asset page and in the meter readings export, instead of a long row of zeros.
- On a phone, overdue work orders and the daily digest now come as one notification each («12 work orders are overdue») instead
  of one per work order, so a new assignment is never crowded out: Android stopped showing an app's notifications after about fifty. The same holds
  for internet pushes and the iPhone's plant Wi-Fi connection.

## 0.23.0 — 2026-11-19

- A connected LineKeeper On device can now read its machine's record from LK Up: open work orders, the repairs of the last three years with their cause and action, the parts used, component swaps and planned maintenance — no names of people and no costs. The device shows it to the mechanic at the machine; LK Up still never sends the device a command.
- Help: **LineKeeper devices** says what a connected LineKeeper On device sends (stops with their alarm, requests from **Call maintenance** and from its findings, run hours and cycles as meters, the PLC program and HMI project as documents), and **Requests** explains the requests a device opens.
- Managers and admins whose machine stops are all typed by hand see one quiet line under **Last stops**: a LineKeeper On device on the machine records them itself, with the alarm as the cause, and a link **What LineKeeper On is**; **Hide** puts it away on that screen for every machine. Settings → **LineKeeper devices** with no device says what a device sends. Technicians, operators and viewers see nothing new.

## 0.22.1 — 2026-11-17

- The Windows server installs on older PCs: it no longer needs a processor with AVX2 (before, on such a PC the service never started and Setup said the server did not answer within 90 seconds), and on a Windows 10 PC without Microsoft Edge WebView2 Runtime Setup installs it for the Assistant, or opens LineKeeper Up in the browser when it cannot.

## 0.22.0 — 2026-11-08
- A machine whose LineKeeper On device has read its drawing shows **On the drawing** in **Parts and BOM**, after **Also fits** (technician and up, and viewers; online only): the part numbers the drawing prints, what each is for, the sheet and whether somebody has checked it. A number is **In this machine's parts**, **In your catalog** or **Not in your catalog**; a manager taps **Add to this machine** or **Add as a new part** (a part without stock, with the drawing in its description), **Add all**, or **Hide** a number and **Show again**. Nothing is added by the device itself, and a number on the drawing is not stock.

## 0.21.0 — 2026-10-25

- Lists fit a phone: Work orders, Assets, Parts, Requests, PM, Documents, Procedures, Tools, Purchase orders and People keep one main button beside the title (**+ New**, **+ Add**, **Report**); the other buttons — Import CSV, Print labels, Purchase orders, Counts — are rows of the **⋯** at the end of the search line, and from 900 px wide they stay in the header as before. Search, **Filter** and **⋯** share one line, the count is a small caption under the chips, and Mine | All, **Overdue**, **Today**, **On hold**, **Done**, the parts' **Below min**, **Over max** and **Not moved**, Locations | Assets | Components and the Requests tabs are one row of chips that scrolls sideways. The first work order on a phone sits about 110 px higher.
- On a phone, pull the top of Home or of a list down to sync, as in any feed: the bar under the top rail says **Pull to sync**, then **Release to sync** past the line, and a release runs the same **Sync now** as in More › Sync — **Syncing…**, then **Up to date**, or **Offline** / **Could not sync** with a link to the details. It works on Home, Work orders, Requests, Assets, Parts, Stock counts, PM, Calendar, Documents, Procedures, Tools, Purchase orders, Free tasks, Notifications and People, and only from the top of the page: on a record, in a form, in a sheet or menu, with the keyboard up or while a sync runs a pull does nothing. In Chrome on Android the pull no longer reloads the whole app on those screens.
- A record opens at its top, and Back returns to the list where you left it: the same filters and the same place in a long list, including the rows you had added with Show more.
- On a phone the top bar now has **‹ Work orders** (the screen above) on every screen below a main one — **‹ Home** after a scan, **‹ More** on the screens of the More sheet, **‹ Back** on Search and Notifications; it goes back to the list as it was.
- On a desktop a line of crumbs above the title leads up the tree: Settings › People › the person, Parts › Purchase orders, Assets › the place and the machines above a meter, a component or a check.
- The pages no longer draw their own **← Settings**, **← Assets** or **← Back to the machine** link under the title: the phone's **‹ Parent** and the desktop's crumbs are the way up, and they lead where the link led — the edit forms to the record they edit, a check, a remark or a report opened on a machine back to that machine, a follow-up or a child work order to its source, a remark's work order to the remark; **Child of WO-12 · title** stays as a line saying what the new work order is linked to, and the bulk PM form has **Cancel**.
- The top bar has search and the **bell** with the number of unread notifications on every screen of a phone (the count left the More tab); on a desktop the search field stands in the middle, and the person's own things — notifications, appearance, language, sign-in security, sync, **Sign out** — are behind their initials at the right end. Sign out and the language switch left the bar.
- The More sheet on a phone starts with who is signed in (initials, name, role and site; a viewer reads **Viewer · View only**) and groups the screens as **Work**, **Plant** and **Me**; Sync shows its state (**up to date · 10:58**, **3 waiting**) and **Sign out** is the last row. Search and Notifications are no longer in it.
- The machine's page by role: on a phone the sections fold into rows with a count — **Work orders · 3 open · 12**, **Meters · 2**, **Parts and BOM · 14**, **Documents**, **Downtime · 3 stops · 90 days**, **Details**, **History** — in the order of your role (a technician starts with the work orders; a manager with work orders and downtime; an operator with downtime while the machine is stopped), the action bar is one main button and ⋯ instead of two rows of buttons, an operator who scanned the machine no longer sees the same two buttons twice, Edit, History, Save as template… and Connect device… move to the page's ⋯, and on a wide screen the rows sit in two columns. The status reads **Running** and **Stopped**, and a high criticality reads **critical to the line**.
- A long page title keeps its words whole: the buttons beside it move under the title instead of a word like Notifications breaking in two.
- A tablet, or a phone held sideways (600 to 899 px wide), gets the phone's screens, only wider: a table is two-line rows instead of nine columns to scroll, the header is the short one, the calendar is the day-by-day agenda, and the dashboard and the wall board are one column. On a big screen a record or a form (a work order, a machine, a part, a setting) is at most 1 100 px of text wide and stays on the left, beside the menu, where the lists start.
- Settings is shorter and says what is set: a technician, an operator or a viewer sees only their own rows — My notifications (**Banners on** or **Banners off**), Appearance (the theme's name), Language, Sign-in security, My certificates, Sync (**up to date · 10:58**, or how many changes wait) and About (the version) — in one list under their name and role; the empty "Nothing to configure yet" and the lists of teams, shifts, templates and vendors they could only read are gone from there. A manager or an administrator gets the plant's pages in groups — **Plant**, **People**, **Work**, **Notifications**, **Server** — under a **Search settings** box that finds a page by its name or its words, with their own rows last; an administrator whose first-run setup is not finished sees **Finish the setup** above them, and devices waiting for approval show on the **Devices** row. On a wide screen the groups run in two columns.
- The work order's page is shorter: its header holds the status and **Edit**, and the rest (Create follow-up, PDF, PDF options…, Audit trail, Save as template…, History) sits behind **⋯** instead of **More…** / **Fewer**. A row of section tabs under the header — **Overview**, **Checklist**, **Parts**, **Time**, **Timeline** (the ones your role sees, with the checklist and timeline counts) — stays in view while you scroll and follows where you are; a tap takes you to the section. Details, Documents and Links now follow the description, and on a screen 1280 pixels wide or more the page has two columns: the facts, checklist, parts and time on the left, the timeline (the comment box first), documents and links on the right.

## 0.20.0 — 2026-10-24

- LineKeeper On devices, what the machine saw: a stop the device saw something behind shows **What the machine saw** under it in Downtime — the finding, the two points it lies between, where to look and what to check first, and whether the device saw it at the stop or some minutes after it began (a finding usually opens a minute or two later) — and the same lines on the work order made from the stop's request or from the finding's, a line **Machine saw:** on the stop in the machine's feed, and a section in the Case PDF, **Stops with what the machine saw**. The first thing the device says about a stop is kept. Technicians and up, online.
- LineKeeper On devices, machine map: a machine whose device has named its mechanisms shows **Machine map** after Downtime — a chip per mechanism with a lamp and a word, **Finding**, **Slower than before** or **Nothing flagged** (never green: it does not mean healthy). Tap a chip to see **Records that mention** that name: the machine's open work orders and requests, its sub-assemblies and positions, documents and parts whose title, description or name says it; it is a match by the words, and the sheet says so. Technicians, managers, admins and viewers see it, online only. Needs the new server; the device sends it with its next software update.
- LineKeeper On devices, recovery readiness: a machine with a connected device shows **Recovery readiness** after its Documents — what the device has saved for a recovery (the PLC program, the HMI project, drive parameters, the controller identity, the configuration backup, the recordings), each with a lamp for **Saved**, **Out of date**, **Missing** or **Unknown**, when, and the device's own note — and a closed **Control cabinet** with the modules the saved program expects (catalog number, **Rev**, slot, role) and **In stock?**: the spare part whose manufacturer part number is that catalog number, with how many are in this site's storeroom. Technicians, managers, admins and viewers see it, online only; the machine's Case PDF gets one line (**Recovery readiness (LineKeeper device, …): 4 of 6 saved, 1 out of date, 1 unknown**). Needs the new server; the device sends it with its next software update.
- On an iPhone, Settings → My notifications says whether this version of the app can use local push on the plant's Wi-Fi: **Local push: not available on this build**, or **waiting for the plant's Wi-Fi**.
- The iPhone app gains its notification extension; it stays switched off until Apple allows it.
- The iPhone app registers for notifications over the internet when its version is allowed to: after sign-in it hands the phone's token to the plant server, a push shows even while the app is open, a tap opens the work order or request, and Settings → My notifications says **Internet push: not available on this build** until then. Nothing else changes.
- Settings → Notifications connects the server to a push relay (its address and key, with **Test** and **Remove**; the key is never shown again), and My notifications says **Phone: internet push** for a registered phone and **Internet push: not set up** where no relay is set.
- The push relay: a small stateless service that holds the Apple and Google keys and forwards a plant server's notification to a phone.
- The server can hand a notification to a push relay for a phone that is away from the plant; the relay, the setting and the iPhone app follow.
- The Android app now keeps your notifications coming with the app closed: after you sign in and allow notifications, a small service holds a connection to your plant's server and shows each new notification — a work order assigned to you, a request — within seconds, even with the screen locked — the shade carries one quiet line, **LK Up connected to** your plant, and while the app is open in front it shows the banner itself and the service stays silent. Tap a notification to open it. It comes back after a restart, asks once to be allowed to run in the background (Android may otherwise stop it to save battery; Xiaomi, Huawei, OPPO and Samsung phones also need their own *autostart* setting), works on any network that reaches the server and stops when you sign out. Settings → My notifications → **How this device is reached** says **local push** while it runs. The iPhone does not have this yet.
- A site can name the Wi-Fi networks its phones use: Settings → Organization → Sites has **Plant Wi-Fi networks** (up to 10 names, as a phone shows them; an administrator or the site's manager edits them), and Settings → My notifications has **How this device is reached** — a line that says whether a notification finds this phone or browser when the app is closed ("In this browser while it is open", "Phone: in the app only", later "Phone: local push on …" or "internet push") — and **Plant Wi-Fi**. The phone service that uses the names is not in the app yet, so the line says "in the app only" or "none" on a phone for now.
- The iPhone app now sets reminders itself for the work you are responsible for: 8:00 on the due day (plant time) for each work order assigned to you or your team and each preventive maintenance date of your schedules, and one hour before a due date that has a time — they ring in airplane mode, with no server; each sync takes back what is done, moved or given to someone else, and signing out takes them all away (the next 14 days, the nearest 60; Sound and vibration in My notifications decides whether they sound).
- The banner chimes, and vibrates on a phone; Settings → My notifications turns banners and sound off for this screen (a phone's silent switch mutes the chime, not the vibration; a browser chimes after its first tap or key); a station tablet shows the signed-in person's banners and takes them away at Sign out.
- A new notification shows at once as a banner at the top of the open app — site name above the line, tap it to open the work order, a swipe or the ✕ to put it away, up to three at a time — and the bell counts it before the sync brings it. This is for the screen that is open: a locked or background app, the chime and a station tablet follow.
- A phone can now read that notification stream in the background with a key of its own, made by the app for that phone and stopped the moment the phone signs out, is removed, or its person leaves; the key opens nothing else in LineKeeper Up (and no other key opens the stream). Nothing changes in the app yet.
- The server sends each person's notifications the moment they are written (`GET /api/notify/stream`), for the instant phone notifications to come; nothing changes in the app yet.
- An operator ends any stop of their site: if a mechanic forgot to end a stop, or it came from a report or a LineKeeper device, **Machine running again** now shows for an operator too (on the machine's page, below the scan tiles), not only for a stop they recorded themselves. Operators change only the end and the note: the reason, the start and the machine stay the mechanic's, and only a manager deletes a stop. Needs the new server and, on the iPhone, the next app build.
- A retracted entry now stays retracted after the app is closed and opened again: a labour entry, cost, comment, photo or check taken back on another phone (or on this one) used to come back as live on the phone after a restart. A phone that had already lost such a retraction before this version puts it right the next time the app is opened.
- A team marked **Washdown crew** gets **My machines today** on Home: each machine with a washdown checklist and whether it was washed today. The manager's Today on the floor and the digest count the washdowns.
- A machine can have a washdown checklist: on **Washdown done** the crew answers it at the machine — covers closed, guards in place, tags removed. Every No goes to the mechanics as a remark, and the machine's scan says **Washdown left: …** until a mechanic answers it.
- The manager counts the checks asked at a moment: on the procedure, under **When to ask**, **Count a check missed after … min** (5 to 480, 60 when empty) says how long a check may take after its moment. Home's **Today on the floor** gets a **Checks asked** line — how many were asked today, how many were done in time and how many were missed — and the daily digest says the same since yesterday 7:00. A late check still clears **Check due** on the scan, but the moment stays counted as missed. Nobody on the floor is told about a missed check and nothing is sent.
- A machine's check can be asked at shift start, at shift end, after a washdown or after a stop: on the procedure, under **Operator check**, a manager ticks the moments in **When to ask** (shift moments use the shifts of the machine's site; a stop counts from 15 minutes). The operator's scan then says **Check due: after washdown** on **Check the machine** until someone checks the machine (a late check clears it too), and technicians and managers read the same line, with the time, among the machine's facts. Where the check asks after a washdown, **Washdown done** on the scan records the washdown in one tap (also offline) and shows in the machine's story and History. Nothing waits for the check and nothing stops. Phones before this version do not show the line or the button; a washdown they receive reads as a comment, **Comment · Washdown done**.
- Operators check the machine from the scan: a manager marks a procedure **Operator check** and picks it for the machine (**Edit**, **Operator check**); anyone of the site then scans the machine and taps **Check the machine** to answer it on one screen with big **Yes** and **No** buttons and numbers (a number out of its limits counts as a **No**). Each check is saved as it is, also offline, and the tile reads **Last:** with the time, who checked and how many were a **No**; technicians and managers see the same line on the machine's page, with a **Check the machine** button there. Every **No** goes to the mechanics as a remark with the item's words, a photo and a few words the operator adds; the next check's **No** on the same item adds **Still no** to that remark instead of a second one. A check shows in the machine's story and History (**Check · 1 No**), has a page of its own with its answers (a manager can remove it), and **Today on the floor** and the daily digest count the day's checks and their **No** answers. Phones before this version do not show the check yet.
- The manager observes the floor: Home has **Today on the floor** — the day's remarks (sent, seen, fixed), the quick fixes with their minutes and the free tasks, each opening its list — and one line saying how many **floor-only** remarks were sent, a number only, never their words. Three remarks on one machine within 14 days (in any state, floor-only ones counted too) list the machine under **Repeated remarks** and put a note on its page, **make a work order**, that opens the form filled from the newest remark; a work order made since clears it. The daily digest carries the same: remarks sent, seen and fixed, quick fixes and their minutes, and the floor-only number. Quick fixes are a line of their own in Reports → Work orders and a **Fix → Quick fix** filter in Work orders; the requests export has a **kind** column and the work orders export a **quick_fix** column.
- Free tasks: mechanics have a **Free** tile on Home and a **Free tasks** page listing the work orders, requests and remarks nobody has taken yet — a stopped machine first, then the most urgent, then the oldest. **Take it** makes a work order yours (nothing else changes) or turns a new request into a work order of your own; **Take and start** on a work order does both steps at once. If two people take the same work order, the first one gets it and the other is told that someone else took it first; a work order given to a team is free for that team only.
- The machine's story on the scan: below the buttons (and, for a manager, in place of the bare History link) **What happened here** lists the machine's last five events, newest first — remarks and how they ended (**Seen by**, **Fixed by**), stops with their reason and, from a LineKeeper device, **From the device** with the alarm, quick fixes with their minutes and finished repairs, and the requests made about it; an operator sees the remarks of their colleagues and what became of them. Tap a row to open it, **All history** goes to the machine's History, which now has a **Remarks** chip and shows a quick fix as one line.
- Quick fix without a remark: when an operator told you out loud and you fixed it, scan the machine and tap **Quick fix** beside **New work order** (or use the same button on the machine's page) — the machine is already chosen and 15 minutes are picked, so one tap on **Confirm** records a finished work order marked **Quick fix** titled **Quick fix on** and the machine's name, with that time as labour. Change the time, add what you did by text or voice if you like (the first words go after the machine's name in the title), and leave **Machine is running again** on to end the machine's stop. Technicians, managers and administrators have it; operators and viewers do not. Nobody is notified, because there is no remark to answer.
- Make a work order from a remark: beside **Seen** and **Fixed…**, a mechanic (or a manager who can read the remark) now taps **Make a work order** on an operator's remark — on the remark's page or in **Remarks on this machine** after a scan — and the New work order form opens with the machine, title and words of the remark already filled in (for a **Floor only** remark only the machine and the title **From a floor remark**, so managers never read its words). Saving it accepts the remark into that work order and tells the operator; a remark never asks **Did it help?**. A quick fix the server refuses (its machine was deleted, a role taken away while the phone was offline) no longer tells the operator that it was fixed.
- Fixed it on the spot: beside **Seen**, a mechanic (or a manager who can read the remark) now taps **Fixed…** on an operator's remark — in **Remarks on this machine** after a scan or on the remark's page — picks how long it took (5, 15, 30 or 60 minutes, or another number), says what they did by text or voice if they like, and confirms. That records a finished work order marked **Quick fix** with that time as labour (no Done sheet, no approval), closes the remark and ends the machine's stop when it is running again; the operator reads **Fixed by Tom · 14:40 — belt tightened** on the remark and gets a notification (Telegram too). A work order from a **Floor only** remark keeps only the mechanic's own words and reads **From a floor remark** to managers.
- Answering a remark: a mechanic (or a manager who can read it) taps **Seen** on a remark — in **Remarks on this machine** after a scan, or on the remark's page — and the operator who wrote it reads **Seen by Tom · 14:05** on the remark, in the machine's list and in Remarks, and gets a notification (Telegram too when it is connected). Each person's first tap counts; a second tap changes nothing. The writer never has the button, and a **Floor only** remark is answered only by mechanics and administrators.
- Tell the mechanic: scanning a machine now gives an operator a second button, **Tell the mechanic** — a few words, a photo or a voice note that reaches every technician of the site (and the managers' bell) without waiting for anyone to triage it. The machine's page lists its recent remarks, the technician's scan shows them first, and a remark never counts as a new request. Tick **Floor only** to keep a remark from managers: operators, technicians and administrators still see it. Requests has a **Remarks** tab that lists them, newest first (an operator's Requests page has the switch **My requests | Remarks**, so they read their colleagues' remarks too), and the machine's own page has the same **Tell the mechanic** button beside **Report a problem**.
- Components sent out for repair: a component that is not installed now has **Send for repair…** on its page — type where it went, the vendor's RMA number and when it is expected back — and its status becomes **At repair** (an amber badge; the note starts with a dated line with those details). A unit at repair is not offered when you Install or Replace; **Back in stock** makes it a spare again with its own serial number and a line in the note. The page has a **History** button that lists who sent it, who got it back and the other changes. An installed component is removed from its position first, as before. Phones on an older build show a unit at repair as a spare.
- Planned maintenance while the machine is stopped: when a machine is down (a stop you entered, a request with the machine stopped, or one from a LineKeeper On device), technicians and up see **While it is stopped** under **Down since** on the machine's page — its planned maintenance, and that of its sub-assemblies and positions, that falls due in the next 14 days, soonest first (five, then **+N more**). **Do it now** makes that work order today, with the schedule's checklist, estimate, assignee and team, instead of waiting for its lead time; it works offline, pressed twice or on two phones it still makes one order, and when the server was first the phone's copy is dropped quietly. Schedules that count by a meter, rounds over several machines and schedules that absorb others are listed with **Open schedule** and are still made by the server; a schedule that asks for a label scan has the button for managers only. The schedule moves on by its usual rules when its lead time begins. Operators and viewers do not see it.
- Telegram, private chats only: the bot now connects only from a private chat. If the link is opened in a group, the bot asks for a private chat instead and the link stays valid, so notifications about your work orders and requests can no longer end up in a group. A connection made earlier from a group sends nothing any more: **Settings → My notifications** shows **Needs reconnect** with a line that says why, and **Connect Telegram** fixes it from a private chat.
- Voice notes: on a work order, a request and a machine, **Record a voice note** lets you say what you see instead of typing it. Tap it (the phone asks for the microphone the first time), talk for up to three minutes, press **Stop**, listen, then **Save voice note** or **Discard** — nothing is added until you save. The note is kept like a photo: saved without a network it waits on the phone and goes to the server later, it shows in the work order's timeline (and in a **Voice notes** section on the request and the machine) with a normal player, and everyone who can see the record can play it. The iPhone app needs its next build for the microphone. Notes are only audio: nothing is transcribed.
- Wall board: **Settings → Devices → Wall boards** makes an address for a screen on the shop floor that needs no sign-in. Opened there once, the screen shows one site in large type on a dark background — the machines that are down with how long they have stood still, the open work orders from the most urgent, and the new requests — and refreshes every 30 seconds. Nothing on it can be touched. If it loses the server, a red bar says **No connection** with the time of the last data and the numbers stop; it never shows old data as current. It carries only machine codes and names, titles, numbers, priorities and reasons — no descriptions, comments, costs or people — and a board's key opens that screen and nothing else. The address is shown once; **Revoke** makes the screen say "Not authorised" at its next refresh. It needs the server (a board does not work offline).
- Telegram, writing back: once your Telegram is connected, the bot also listens to the same private chat and does what you ask as you, with your own role and sites. Send a machine code with a few words and a photo (`A-0042 belt is slipping`) to report a problem; reply to a notification about a work order to add a comment, or reply "done" (or a ✅) to finish a work order assigned to you; reply to a notice about a machine to report a problem on it; send a message without a code and the bot asks which machine, with your last five as buttons. It answers in your language in the same chat, refuses what your role does not allow, a machine you cannot see, and photos that are too large or not images, and ignores group chats. A change made this way reads «Telegram» in the record's History. Send `/help` to the bot for the list.
- Calendar link: **Settings → My notifications → Calendar link** gives you a private address to subscribe to in a calendar app. The calendar then shows, as all-day items, the work orders assigned to you that are still open and your planned preventive maintenance, from a week back to 90 days ahead, on the day in the machine's site time; a finished order drops out and a planned maintenance date turns into its work order without showing twice. Only titles, the machine, the priority and the status go in, never costs or notes. The address is shown once; **Make a new link** replaces it and **Turn off the link** ends it. A calendar app on your own phone or computer reads it over the plant network; Google Calendar, which fetches from the internet, cannot reach a plant-network address.
- PM that caught nothing: Reports has a new block under **PM on time**. It lists the preventive schedules that were finished at least three times in the period without finding anything — no failed checklist item, no work order made from the run, no parts used or reserved — and suggests lengthening the interval or turning the schedule into a walk-round; below them it lists the machines that broke down at least twice in the period although their PM was finished on time. A schedule with fewer than three runs is not judged (a note says how many), so a monthly schedule needs a quarter. **PDF**, **Excel** and **CSV** work as in the other blocks; the block is not a dashboard tile. Nothing is stored or synced for it.
- People reports: **Labour by person and day**, **Technician load** and the technician rows of **Did it help?** in Reports now sit behind a **People reports** switch in Settings → Modules. A new plant starts with it off; a plant that already has labour entries keeps it on, and an administrator can turn it off or on at any time. Off, the two blocks are not offered on dashboards, **Did it help?** lists assets only, and the server refuses their PDF and Excel files; nothing is deleted and labour keeps syncing. Records belong to the machine, not to the person.
- Machine Case PDF: on a machine's page, under **Reliability**, pick a period (**Last 90 days**, **Last 12 months** or a custom range) and press **Case PDF** for one printable sheet to take to a meeting: the machine's stops and their hours by reason (its sub-assemblies and positions count with it), the maintenance cost (labour, parts, other costs), the three most frequent problem codes, and the repeats. Settings → Document theme → **Machine case sheet** takes the cost of a downtime hour (administrators set it, managers see it): with it the sheet adds the cost of the downtime, breakdown hours times that cost; empty, the line is simply not printed. The cost lines appear only for people who see costs. It needs the server, like the work order PDF. A phone on an older version cannot save organization settings once the cost is set.
- Repeat repairs: starting a work order or a report on a machine that was repaired in the last 30 days shows a note («This machine was repaired recently · Fixed 3 days ago»), and **Same as last time** copies that repair: on a work order its estimate, problem and cause codes and the parts it used (reserved, not issued), with the two work orders linked as **Related**; on a report its title and kind of problem. **Undo** takes it back. The machine's **Reliability** block and Reports → Reliability gain **Repeats**: repairs that came back with the same problem code on the same machine within 90 days of the previous one. All of it works offline.
- Machines: a **Machine note** on every machine, at the very top of its page and so the first thing after a scan: what misbehaves, what to do before start. Technicians and up add it (**Add a machine note**), change it (**Edit note**) or remove it (an empty text), also offline; operators and viewers read it. Phones before this version do not show it yet.
- LineKeeper On devices, files: the PLC program (an .L5X, checked by what is in the file, not by its name) and the HMI export the device keeps appear in the machine's Documents as **PLC program (LineKeeper)** and **HMI project (LineKeeper)**, readable by everyone who reads the machine's documents, operators too. A new revision is added only when the file on the device changes; the same file again changes nothing. Open downloads the file as the device kept it. A file larger than Settings → Organization → Largest file is refused, and the device says so on its own screen. If you remove the document, the device does not make it again.
- LineKeeper On devices, findings: when the device's diagnosis keeps finding a fault (a transition that never comes, a signal that never changes), a request **Device finding: …** appears on the machine with the point, the boundary and what to look at, high for a critical finding and medium for a warning. There is one open request per finding on a machine, never a second while it is open. When the device no longer sees the finding, or sees it again, it adds a comment to the same request and leaves closing it to you; if you rejected or finished the request and the finding returns, a new request opens. A finding never makes a work order.
- LineKeeper On devices, run hours and cycles: the device sends its running total and LK Up keeps it on the machine as the meter **Run hours (LineKeeper)** (and **Cycles (LineKeeper)** when the device counts cycles), one reading per report, made by the first report. A device connected again, or a new one, goes on with the same meter, and a total that starts again from lower counts on from where the meter stood. A PM schedule by meter (Maintenance, every 250 h) on that meter makes its work order by itself, as it does from readings typed by hand; the meter's page shows the readings, total, rate and forecast as usual.
- LineKeeper On devices, call for maintenance: when someone presses **Call maintenance** on the device, a request appears on the machine (**Help requested: …**), **Critical** and linked to the stop when the machine is stopped, with the stop's alarm, what the device sees and its last events in the description; pressing again within the same stop or 15 minutes adds a comment to the same request instead of a second one. The device can ask only for the state of its own requests (new, accepted, in progress, done, rejected).
- LineKeeper On devices, the cause of a stop: the alarm that stopped the machine is added to the stop's note as a line **Alarm <code>: <text>**, under what a person wrote; the same alarm is added once per stop, and the line shows also after the stop ended.
- LineKeeper On devices, the mark: a stop the device recorded reads **From the device** in the machine's Downtime block, also after it ended; nobody can set or change the mark from a phone or the web. From technician up, each stop has a **History** button, and the lines the device wrote read «Server · LineKeeper device <its name>».
- LineKeeper On devices on the phone: an administrator opens a machine, presses **Connect device…**, scans with the phone app the QR the device shows (Settings, LineKeeper Up, Connect with the LK Up app) and presses Connect on the device's own page, which opens in the phone's browser; on the web, **Copy the link** and paste it on the device. **Settings → LineKeeper devices** lists the links with the machine, the device, its last contact and **Revoke**; Security words the events.
- LineKeeper On bridge, server side (first step): an administrator can connect a LineKeeper On device to one machine — a key shown once, pasted on the device — and the device then reports when the machine stops and runs again. A stop appears on the machine's page as **Not specified** from the minute the device saw it, and ends by itself; a stop a person already started within 15 minutes is taken over, not doubled. The device sends; LK Up never sends anything to it.
- Parts: scan the label of an empty box (or type its code) and the part's page offers **Reorder**: one line on the vendor's draft purchase order for what would be ordered if the box were empty (back to the maximum, at least the vendor's minimum order), counted once — a part already on order says so — and offline too; two phones that reorder the same box end with one line. A manager reviews and sends the draft.
- Downtime reasons: a new stop is **Not specified** until someone says why (it was a breakdown by default, so every unexplained stop counted as a failure). **Operator error** and **Bad material** join the built-in reasons. **Machine running again** (asset page and the Done sheet of a work order) asks for the Reason when the stop has none; the downtime import reads an empty reason as Not specified. Reports and the asset card say how many stops have no reason and are not counted in failures, MTBF and availability.
- Failure codes: the starter set gained **No fault found** (NFF, a problem code); a plant that loaded the thirty gets it with **Add the missing starter codes**.
- Downtime history from a spreadsheet: Reports → **Import downtime** reads one row per stop (machine, started, ended or minutes down, reason, note, work order) from CSV or Excel, with a preview; your own reasons are created on the way; a second import updates the stops instead of duplicating them. The Excel workbook of templates gained a Downtime sheet.
- Import pages: next to Download a template, **Excel workbook** saves one .xlsx with all five templates (drop-downs, text codes, real dates, a next-due formula for PM schedules); the same workbook, with a page per template and a filled example, is at linekeeper.net/up/templates. The imports read .xlsx directly.
- Imports: the import pages (assets, parts, people, PM schedules, work orders; vendors, vendor parts, storeroom limits) read an Excel workbook (.xlsx) directly: pick the sheet when there are several; dates and codes with leading zeros arrive as typed. CSV and pasting stay as they were.
- Phone app: the scanner reads vendor barcodes (Code 128, Code 39, EAN, UPC, ITF, Data Matrix) besides QR; a barcode whose number is a part's manufacturer part number opens that part.
- Phone app: a short buzz confirms a recognised scan, a checklist answer, Start / Hold / Done, a sent report and a part taken.
- Scan landing: **Add reading** on a machine with meters opens the first meter's reading form.
- Finish the work order: the last causes and actions written on the same machine are offered as chips under Cause and Action taken.
- Phone app: after a background sync, new notifications (a work order assigned to you, a comment, a critical request) show as phone notifications; a tap opens the record. Not push yet: the phone syncs in the background about every 15 minutes when the system allows.
- Phone: page headers drop their description (the «?» keeps the help) and put the title and the main button on one line; pages whose text is an instruction (Trust, Connect, counts, tools, templates) keep it.
- Phone: every list opens with one row — search and **Filter** — then the count with **More…** (exports, Select); Views and Sort moved into the Filter sheet; the chips show only the filters you set, in one row that scrolls sideways.
- Phone: the calendar's toolbar is one line — ‹ the week › and Today; Show PM is in Filter; when nothing is planned in the shown days, **Go to the nearest work order** jumps to it.
- Work orders: an empty list says why and offers **Show all** or **Reset filters**.
- Phone and tablet: small buttons, Pass / Fail, filter chips and the home lists' links are taller on a touch screen (a gloved thumb); Pass / Fail are two wide half-buttons that fill green or red.
- Report a problem: **Find an asset** above the machine list, the «Is the machine stopped?» row toggles by a tap anywhere on it, chips with earlier wordings for the same machine or site fill the title, and **Take a photo** / **Choose photos** send several photos with one report.
- Parts: **Scan a label** in Use a part… and Reserve a part… picks the part from its QR; Use in a work order… on a part page opens on the work order you are timing.
- Work orders on a phone: **Photo** and **Comment** in the bottom bar; the header's PDF, History and the rest sit behind **More…**.
- Phone app and touch screens: Sign out asks first; the EN | ES switch moved from the top rail into More.
- Phone app on Android: with the keyboard open the tab bar steps aside and the line you type stays below the header; before, in a long form such as closing a work order, the first line hid under «LK Up».
- Phone app: **Scan the invite QR** on the sign-in screen pairs the phone from the QR the administrator shows, with no code to type after a sign-out.
- Sign-in: an invite opened on a device that is already signed in now asks — **Sign out** (the invite is then used by itself) or **Keep working** — instead of going home in silence.

## 0.19.0 — 2026-10-12

- iPhone app: **Sign in with …** (single sign-on) opens the system sign-in sheet on iOS 17.4 and newer and signs you in when it closes; older phones keep the password form.
- Work orders: **Add child work order** in the Links section opens a new work order prefilled from the parent and links it as its child when you save.
- Documents: every PDF the server prints — a work order, a list or report, a purchase order, the audit trail,
  the Report a problem poster — has a new look: a coloured band with the organization's name, the number in
  colour, tinted table headers and striped rows. Nothing moves on the page; the ink-saving black-and-white
  look stays as the «Classic» preset. Choosing a preset, the colours and a font comes next.
- Audit trail PDF: the Changes column now reads «Status: Open → In progress», «Assigned to: Ann Admin»
  — field names in words, people and records by name and number, times in the site's zone — instead of
  the raw data. The CSV export is unchanged.
- Documents: four looks for the PDFs — Classic (black and white), Modern, Andon (a dark band, as the
  boards on the floor) and Formal (navy, a serif face for the papers that go to management) — each
  with its own colours and font; Source Sans and Source Serif ship with the server and print Cyrillic
  and Greek names as they are. The choice is stored per organization; the settings page comes next.
- Settings → Document theme: pick the preset, the two colours and the font and watch a sample page redraw
  before you save; managers can look, admins choose.
- Work order PDF: «PDF options…» beside PDF and PDF (zip) — leave out the cost, the status history, the
  custom fields or the sign-off lines, add the comments, choose the photo size (or print «Photo attached»
  instead). The choice stays on your device.
- Reports: a saved report shown as bars or a line now prints its chart above the table in the PDF, and in
  the PDF the scheduled email sends — in the organization's document colours.
- Reports: a report with a period shows four tiles over its chart — this period, the period before, the
  change with its percentage, the records — on the screen, in its PDF and in the scheduled email's PDF.
- Security: when a phone or the Mac app signs in as a different person on the same device, the proof it
  sends that it holds its own key now also names the server it was made for, so it cannot be reused on
  another LineKeeper Up server. Nothing changes on screen.
- Android: the phone app's camera component is updated so the Android version meets Google Play's
  16 KB memory-page requirement (groundwork for the Google Play release; nothing changes on the phone).
- Android: the app opens on phones whose Android System WebView is older than Chrome 137 (it stopped at
  "The local database could not be opened"); the device key is handled by the app itself there.
- Android: PDF, CSV and Excel exports and the recovery keys file open the phone's share sheet (save to
  Drive, print, send); the buttons were missing on Android.
- Android 15 and newer: the tab bar no longer sits under the gesture bar and the status bar area matches
  the header.

## 0.18.2 — 2026-10-08

- Windows: the LineKeeper Up Assistant speaks Spanish too — it follows the language Windows shows,
  and Settings → This app has an EN | ES switch. The web app's First steps on a Windows server now
  point to the Assistant in the Start menu.
- Windows: the server now starts with Windows instead of about two minutes later (it still waits for
  the network before it makes its certificate).
- Windows: the Assistant can choose the folder for automatic backup copies itself (Setup, last step,
  and the Overview): pick a folder or type a network path, and it says plainly why a folder does not work.
- Windows: after a reinstall with fresh data the Assistant offers "Forget this server…" instead of
  staying red; the installer's Finish page does it by itself.
- Windows: in the first minutes after Windows starts, the Assistant says the server is still starting
  instead of showing the service as stopped.

## 0.18.1 — 2026-10-07

- Fixed: on iOS 27 the iPhone app could not connect to a server given by a DNS name or a public address ("Load
  failed" right after "Trust this server"); only a plant on a 192.168.x address worked. The phone now accepts the
  server's own certificate authority everywhere, as it was meant to.
- Added: the Mac app has a language setting of its own. Settings → Language offers Same as macOS, English
  and Español; the new language shows after the app is reopened ("Reopen now" does it, the server keeps
  running). Before, the app followed the Mac's language only, and a Spanish-speaking administrator on an
  English Mac had to set the language per app in System Settings.
- Fixed: in Spanish the Mac app's window had no tabs in its toolbar (the six tab titles did not fit
  beside the window title, so macOS hid the control). The title text left the toolbar; the tabs are
  back in both languages.
- Fixed: a photo's or document's type is now read from the file itself, not from its name or the
  browser's label. Before, on a plant's server a camera photo with an upper-case extension
  (`IMG_0001.HEIC`) was refused with "invalid", `MANUAL.PDF` was stored as a plain file without a
  preview, and a PNG named `.jpg` was skipped by the work-order PDF.
- Fixed: the live-update connection that phones fall back to when WebSocket is blocked is no longer cut
  every ten seconds while nothing changes, and a position it has already told is no longer sent twice.
- Fixed: the undo of a restore — restoring the `pre-restore-…` copy a restore leaves in the snapshot
  folder — failed with "snapshot_invalid" on a plant's server. The same fault made `lkup backup` on the
  command line fail while the server was stopped. Both work now.
- Fixed: the server now closes its database properly. Restoring a snapshot works on a Windows PC, and no
  leftover database files stay behind after a restore. A second server started by mistake on the same data
  folder refuses to start and names the file to delete if the first one is not really running.
- Fixed: on a Windows or Linux PC the server's certificate now also covers the PC's own `.local` name
  (for example `OFFICE-PC.local`), so a phone or browser that opens the server by that name no longer
  gets a name-mismatch warning. The certificate is renewed once after the update; the plant QR and the
  trusted authority stay the same.

## 0.18.0 — 2026-10-05

- Fixed: if the server PC loses power or the server is stopped in the middle of restoring a snapshot, the
  next start puts the database from before the restore back and says so in the audit log. Before, the
  server could start on a half-restored copy, or even as a new empty plant. The copy of the database kept
  from before a restore now holds everything up to the moment of the restore; before, it could miss the
  newest changes.
- Fixed: a device can be taken over by another person's sign-in only from that device itself. Before,
  someone with their own password and a phone's identifier could attach that phone to their account; the
  phone then lost its queued work. Switching person on a shared phone now needs the 0.18.0 app; older
  apps are asked to update when they try.
- Fixed: restoring a snapshot no longer brings back what was ended after it — a revoked or forgotten
  device stays out, signed-out sessions stay signed out, used invites and reset links stay used, and
  passwords stay as they are now; the administrator who restores stays signed in.
- Fixed: restoring a snapshot now takes only files from the server's own snapshot folder
  (`backups/snapshots`); before, an administrator's session could point the restore at any database
  file on the server PC. To restore a copy from elsewhere, put it into that folder first.
- Single sign-on: people sign in with the company's own account instead of a LineKeeper password
  (OpenID Connect: Microsoft Entra ID, Google Workspace, or Keycloak / Authentik on your network). An
  administrator fills in Settings → Sign-in once — the provider's address, client ID and secret —
  presses Test and Turn on, and the sign-in page gets a "Sign in with …" button in web browsers. A
  person is matched by the email an administrator wrote on their card, or links their own account on
  their person page (they type their password, and a code if they use two-step sign-in); an email a
  person typed themselves never links, and an administrator is never linked by email. People without
  a password need nothing but the card. "Require for everyone but administrators" stops password
  sign-in for everyone else; administrators keep their password for when the provider is down, and can turn
  Require off then. The audit log keeps every sign-in, refusal, link and unlink. The iPhone app keeps
  invites for now.
- Two-step sign-in: after the password, a 6-digit code from an authenticator app on your phone (Apple
  Passwords, Google or Microsoft Authenticator, 1Password), so someone who learns a password still
  cannot sign in. Anyone who signs in with a password sets it up under Settings → Sign-in security —
  scan the QR code, type the first code, save the 10 recovery codes (each works once, if the phone is
  lost) — and can replace the app, make new codes or turn it off, each time with the password and a
  code. An administrator chooses under Settings → Security who must have it: nobody, administrators
  (recommended), managers and administrators, or everyone who signs in with a password; a person who
  must have it sets it up at their next sign-in, and the administrators see which ones were set up at
  sign-in, and from where. Ten wrong codes within a week block the app's codes (a right code does not
  clear the count) until a recovery code, an administrator's Reset or the server PC's
  `lkup reset-second-factor` clears it; the person gets an email when it is set up, blocked or used,
  when new recovery codes are made, and when someone entered their password and then a wrong code, and
  the audit log keeps every step. An administrator's Reset asks the administrator's own password (and
  code) and signs the person out on every device unless the box is cleared; signing in with a recovery
  code to set up a new phone signs the other devices out, and so does replacing the app under
  Sign-in security with a recovery code. Opening new sign-ins no longer hides wrong codes from the
  email about them, and an administrator cannot clear or replace their own password from the People pages to skip the proof of a
  Reset. The app's secret is stored encrypted, so a
  backup copy does not hold it; a backup restored without the server's keys shows «Needs a reset» for
  those people. It works in the iPhone app and at any address of the server. An older phone app is
  asked to update when its person needs the second step; sessions already open keep working.
- Passkeys as the second step in web browsers: instead of typing the 6-digit code, confirm with Touch ID,
  Face ID, Windows Hello or a security key. An administrator first chooses the Passkey address under
  Settings → Security — one of the server's names (a passkey belongs to a name, so it cannot work at an IP
  address), and the browser must trust the server's certificate. A person with two-step sign-in on then
  opens the server at that name, adds a passkey under Settings → Sign-in security (password and a code,
  then a name) and from then on sees "Use a passkey" after the password; the code and the recovery codes
  keep working, and turning two-step sign-in off removes the passkeys. The person gets an email when a
  passkey is added, and the audit log keeps every passkey added, removed, used or refused. Not in the
  iPhone app: there the code from the authenticator app stays.
- AI assistants can use LineKeeper Up: an assistant that speaks MCP (Claude Desktop, Claude Code, Cursor and
  others) reads as the person of a token, with that person's roles and sites and nothing more. Settings →
  API has a new block, AI assistants (MCP), with the address and the two ready-to-paste settings: one for
  assistants that connect by address, one for those that start a program (Claude Desktop) through
  `lkup mcp`, which keeps the token in a file. The first never holds the token itself: it reads it from
  the environment variable LKUP_API_TOKEN, so the settings file can be shared; Help gives the spelling
  for Claude Code, Cursor and VS Code. An assistant lists, searches and opens work orders, requests,
  assets, parts and purchase orders and shows the stock of a part. It can create a request or a work
  order, change it, move it through its statuses, add a meter reading or a stock movement only with a
  "Read and write" token made with the new box "AI assistants may make changes with this token" ticked;
  the box is off unless you tick it, so a token made for a script or an ERP is not an assistant's, and the
  list marks the ones that are. The box only decides which tools an assistant is offered: an assistant that
  can run commands can still write through the REST API with a "Read and write" token, and only a "Read
  only" token stops it. A retried call makes one record, not two; asking again for a change the work order
  has since moved past is a new change, so an assistant that got no answer to a change reads the work order
  before it tries again, and moving a work order to the status it already has is answered "already
  there", not as a failure. An assistant reads text other people typed, anonymous
  reports included, and can be misled by it: give it a "Read only" token unless it must write. The REST
  API lists gained text search, filters by status, asset, assignee and more, and newest first, and two
  new read-only lists for the ERP: labour entries and other costs of work orders (money only for the sites
  where the token's person sees costs). One example script, `docs/examples/erp-export.mjs`, copies costs
  and purchase orders into CSV files for an ERP, only what changed since its last run; a full export
  names the orders and lines that were deleted and says it is a full export (`manifest.json`), and its
  files are readable by you only, because they hold pay rates.
- History of a record: **History** in the header of a work order, request, asset, part, PM
  schedule, procedure, vendor and purchase order opens the list of its changes — who made each one,
  when, and what it was («Priority: Medium → High», «Status: Open → In progress», a time entry, a
  comment, a part issued). The server keeps it for good, past the 180 days the operation log is
  kept; it shows only what you may read (an operator sees none of the rates and amounts), and the
  reason you gave for a change when electronic records are on. It needs the server: offline it
  says so. A change made on a phone offline shows when it was made and when it reached the server.
- Other programs can read and write LineKeeper Up through a REST API. On Settings → API an admin makes a
  token for one person — the program gets that person's roles and sites and nothing more — read only or
  read and write, for 30 days, 90 days, a year or never (a token for an administrator always
  expires); the secret is shown once, and Revoke stops it at once. Under `/api/v1` a program lists and opens work orders, requests, assets, locations, parts,
  stock movements, meters and readings, downtime, vendors, purchase orders, PM schedules and people (a
  token for an operator sees only that operator's own requests and work orders); creates and changes
  work orders, requests, assets, locations, parts, meters, downtime events and vendors; adds meter
  readings and stock movements; drafts a purchase order with its lines; and moves a work order through
  its statuses. Everything it writes shows on every phone as that person's own. Sending an
  `Idempotency-Key` makes a retried request one record, and `changed_since` returns what changed after a
  listing. The API is described in OpenAPI 3.1 (a link on the same page; no token needed), with a curl
  example to try.
- Webhooks: Settings → Webhooks sends the events of your plant to an address of yours the moment they
  happen — a work order is made, changes status or is done, a request is reported, accepted or
  rejected, a purchase order is submitted, approved, sent or received, a part falls below its minimum,
  a machine stops or runs again, an asset is made, a meter is read. Choose the site (or all sites), the
  events and the format: JSON for your ERP or a script (signed, so it can tell the message is ours),
  Slack, or a Microsoft Teams card; the line is written in the site's language or the one you pick.
  Send a test event to check the address, read the delivery log, send one again, pause a webhook and
  decide at Resume whether the events that waited are sent or skipped. A receiver that is down gets the
  event again for about three hours; after ten events in a row it could not take, the webhook pauses
  itself and the admins get a notice in the bell. An address on your own network is fine. Teams shows a
  title as it was typed, never as a link. After a restore from a backup, changes that phones send again
  are not announced to webhooks; the page says when the server was restored.
- Custom roles: Settings → Roles lists the five built-in roles and lets an administrator make their own — a
  base role with some things taken away, such as «Technician without parts» or «Manager who does not close»
  — and gives them to people from their page in People. A role only takes things away: it never gives more,
  never limits an administrator, and what a person may see still follows their base role. The phone hides
  the buttons the role took away; the server refuses what still arrives (an older phone shows a card in
  Needs attention). Two administrators changing one role no longer undo each other: a save from a page
  that is behind asks to reload. A person whose role is changed finds the change after their next sync.
- GL codes and a budget per site and year: Settings → GL codes and budgets keeps the accounting codes
  your costs are booked to (6100 Maintenance, 6200 Spare parts…), for all sites or one, never deleted —
  deactivate a code and no form offers it, while everything that names it stays counted. An administrator
  keeps the codes for all sites and maps a work-order or a part category to a code in Settings →
  Categories (a manager sees the map and keeps the codes of their own sites); an order line and a single
  cost can name another code. A work order's costs follow its category («GL code: 6100 · …» in Time &
  cost). Parts count when they are received, with or without a purchase order — not when they are used,
  and not the stock a parts import brings in. Set a budget for a site and a fiscal year — a total and, if
  you want, an amount per code (an administrator picks the month the year starts in) — and Reports →
  Budget shows spent, committed (what approved orders still bring) and what is left, by code and by
  month, «Over by …» in red, and all sites side by side with a total per currency (the sites with a
  budget; a note names what the others spent). It says how much of the parts used were never received
  here, which the budget does not count. A purchase order and Add cost say how much of the budget is left
  before you save; nothing is ever blocked. Settings → Export has Costs by GL code, and the work orders,
  labour, costs, movements, parts and order CSV end with the code; labour, costs and Costs by GL code
  hold only the sites where you see costs. Older phones keep working; they do not show codes or budgets.
- A person removed from every site can no longer change anything, and a session they had open no longer
  has a role (an administrator removed this way loses the administration pages at the next request). Their
  devices still sync and read the plant-wide lists until an administrator revokes them under Settings →
  People → the person → Devices and sessions.
- Automations: Settings → Automations (managers and administrators) holds rules that route requests,
  assign work and escalate what waits. A rule says **when** something happens — a request or a work order
  is made, a work order changes status or is done, a machine stops or runs again, a part falls below its
  minimum — or that something has **waited** too long (a request still new, a work order with no assignee,
  not started, past due or on hold, a machine still down, a purchase order still waiting for approval) for
  the minutes you give, again every so often if you like; **only if** it fits (a machine and everything
  under it, a category, a priority, a type, a shift); and **then** it fills the category, assigns,
  sets the team or the due time, raises the priority, makes a work order from a template, tells people
  with a note of your own, or — for administrators — posts to a webhook. Four presets start the common
  ones (Route requests, Line is down, Request waits, High priority unassigned). A rule only fills what is
  empty, raises and tells: it never closes a work order, changes a status, approves or touches money or
  stock, and a work order a rule makes sets off no rule. It acts as the person who saved it last and only
  with what that person may do by hand — if they lose the right, the rule switches itself off and tells
  the administrators; five failed runs in a row switch it off too. **Try on a record** shows what a rule
  would do on a request or work order without doing it, each rule keeps a run log for 30 days, and the
  History of a record says «Server · rule …» for what a rule changed. A rule watches only what starts
  waiting after it was made. The people a rule tells get a notice only if they can read the record; a
  phone on build 24 shows a rule's assignment as usual and gets its notices in Telegram or email. A rule
  runs at most 60 times a minute: a burst (a big batch of requests arriving at once) is cut — the first
  60 run, the rest are skipped and the run log says so — and a rule switches itself off for this only
  when it keeps going over the limit three minutes in a row. When several rules start on one event they
  run in the order of the list, a waiting rule keeps to the same limit (what falls due together fires
  60 a minute, none is lost), and a rule for all sites works at the sites where the person who saved it
  has a role (its page says which). Up to 50 rules for each site and 50 for all sites. The History of a
  record names the rule only to those who may see it, and Settings → Security says what a rule was
  made to do and what each change did.
- Export: in the lists that hold money among other columns — work orders, assets, parts, stock
  movements, vendor prices and stock counts — the money columns (costs, prices, the value of a count)
  are now empty for a site where you do not see costs, for example one where you are an operator. The
  rest of the row is there, in CSV, Excel and JSON; the sites where you see costs are unchanged.
- The History of a work order names a hold of your plant's own reason as the work order's page does
  («Status: In progress → On hold — Crane»), «(removed)» after the name of a reason that was deleted;
  older holds still say «Other».
- A server restored from a backup without the journal starts again after a restart, with its data as it
  was. Before, the restart tried to set up a second plant and the server did not come up until a first
  change was made.
- A phone that has not finished its first sync and cannot reach the server now says so after Sync now
  within about half a minute, as a phone that has synced does; before, «Connecting…» could stay for a
  minute.
- A person who is removed, or who loses their last site, no longer sees the plant. Removing a person
  now signs them out on every phone and browser at once, stops their API tokens for good and deletes
  their unused invites and the unused invites they made for others, and Settings → Security records
  it by name; the Remove dialog lists the devices that hold changes not sent yet (a device's whole queue
  counts, so the number is "up to") — those changes are lost, and restoring a backup cannot bring them
  back — and what the person made for others — their API tokens (revoked with the removal unless you uncheck the box), the webhooks they
  set up and the contractor links they issued, which keep working, and how many unused invites they
  made for others stop working — and warns when one of their
  devices is the server's own Mac app, which must be connected again or its automatic backups stop. A
  device that is told it was removed — also one an administrator had revoked — signs out, clears its
  copy of the plant's data and the refused changes the person had on it, and says so on the sign-in
  screen, with how many changes were discarded. A person who only lost their last site stays signed
  in and sees "No access to any site" until an administrator adds them back; then everything returns
  after the next sync. They are sent no notices by the app, e-mail or Telegram and are shown no
  photos while they have no site. Nobody can remove themselves, take their own last site or lower
  their own role; another administrator can. A membership keeps its person and its site: to move
  someone, remove them from the site and add them to the other. A change refused for one of these
  rules now says why in Needs attention, and the people import leaves the importing administrator's
  own role alone and says so in the preview. An invite made by a removed person stays refused even
  if a backup brings it back. Fixed: "Remove from site" followed by "Add to site" for the same site
  stopped the server.
- Fixed: on a shared station, a PIN typed in the first seconds after the device was made a station could
  open the full app — with Sign out and without the automatic sign-out — instead of the station's
  screen.

## 0.17.1 — 2026-10-04

- A work order that waits for a manager's approval no longer offers **Start timer**: the card says
  «Waits for approval» until the manager approves or rejects it, and then the button is back. A timer
  that was already running keeps its Stop button.
- Settings → Asset templates: choosing a Scope that a part, vendor, procedure or team of the form
  does not fit is refused with «Not available for this scope: …» naming what is in the way, instead of
  quietly dropping those lines from the template.
- Reports → Stock value: a part kept in several storerooms is counted once in the total and in «Based
  on N parts with stock on hand» (each storeroom's own line still counts it).
- A work order's Timeline now remembers why it was held when the reason is one of your own
  (Settings → Hold reasons): «On hold · Waiting for the crane» stays after the work order is started
  again, instead of turning into «On hold · Other» — and says «(removed)» if you delete the reason
  later. The work order's PDF names the reason in its status history too. Holds made before this
  version still read «Other».
- The person who sends a purchase order for approval now hears the decision in the bell: «Mia
  approved PO-12 for Valley Supply», or «Mia rejected PO-12 for Valley Supply: Ask for a better
  price»; tapping it opens the order. Only they are told (Telegram and email are off by default;
  My notifications has two new switches). A part's page now says, under «Reserved by work order»,
  when a reservation the shelf cannot cover may arrive — «ETA 12 Oct 2026 · PO-12», «In draft …»
  or «3 pc short · nothing on order» — the same lines as the work order.
- Settings → Export has three new files: Part reservations (the work order, part, storeroom, how
  much was reserved, issued and is still held), Stock counts (each inventory count with its scope,
  who started and closed it, how many parts were counted and what the close adjusted, in money)
  and Stock count lines (every count of a part, the last one marked). When a contractor answers
  a checklist reading out of limits or fails an item through their link, the notice names them
  («Acme Electric (contractor link) reported out of limits …»).
- Settings → Vendors → **Import prices** and Settings → Storerooms → **Import limits** now say how
  many changes they wrote: «1 change written.», where they said «0 changes written.» although the
  price or the limit had been saved. The asset, part, work-order and people imports with «Update it
  from the file» also count what they updated («1 asset updated»), not only what they created.
- An operator no longer sees a long code where a name cannot be shown: on the page of their own
  accepted request (who triaged it, the history, the manager's comment) and on a work order they help
  on (the assignee, the Timeline, comments, checklist answers) the name is left out or reads
  «Someone». Technicians and managers see the names as before.
- The Reliability figures (Failures, MTBF, MTTR, Availability) on a machine's page and in Reports now
  sit two by two on a phone and no longer push the page sideways.
- The local database in the browser no longer takes for ever to open and no longer signs you
  out. When another tab or window of LineKeeper Up still holds it, the page says «Still opening the
  local database. If LineKeeper Up is open in another tab or window, close it — or reload this page.»
  with a **Reload** button after a few seconds, keeps trying, and opens by itself as soon as the other
  tab lets go. Database files that are busy for a few seconds used to make the browser fall back to a
  temporary in-memory database after three seconds and ask you to sign in again; it now waits instead.
  Reloading a page while the same app saves a long batch in another tab is quicker too.

## 0.17.0 — 2026-10-03

- Parts and purchasing: the parts list has an Available column (stock minus what open work orders
  have reserved) and **Reorder everything below min…** turns the Reorder column into one draft
  purchase order per vendor (parts without a vendor are listed apart). Reorder and the server's
  daily drafts now count what work orders have reserved. A reserved part the shelf cannot cover
  says on the work order when it may arrive («ETA 12 Oct · PO-12», «In draft …», or «nothing on
  order»). A receipt from a purchase order links its order on the part page. **Reserve for a work
  order…** on a part's page; **Use the BOM…** can take from another storeroom. Each part's limits per
  storeroom go out as a file (Settings → Export → Storeroom limits) and come back in on Settings →
  Storerooms → Import limits. Merging duplicate parts also moves their vendor prices and what their
  reservations still hold.
- Purchase orders: Parts → Purchase orders lists the orders to your vendors with the filter bar.
  Start a draft, add lines (the price comes from the vendor's offer) or add every part of that vendor
  at or below its minimum at once; Submit approves it at once under the site's amount and waits for a
  manager over it (Settings → Organization → Purchasing). Mark it sent, then Receive… what arrives:
  each line goes into its storeroom as a receipt, more than ordered asks you to confirm, and the
  order shows Partly received or Received. Keep the invoice with its file; the PDF and the CSV give
  the order to the vendor. With «Draft purchase orders below minimum» on, the server starts one
  draft a day per vendor for the parts that run low, marked «Drafted by the server». Reports → Spend
  by vendor and Spend by month.
- After a manager rejects a work order's approval, the card now says «Rejected: <reason>» (it kept
  saying «Needs approval» and the reason never showed); when the technician asks again it says
  «Waiting for approval».
- Merging duplicate parts now also counts and moves the parts in asset templates: after merging
  Belt B into Belt A, a template that held 2 of A and 3 of B holds 5 of A, and a new machine made
  from it gets its parts instead of «a BOM part not available here».
- In a work order's Timeline and in comments, what the server did on its own — sending a work order
  back to Open after an approval, the out-of-limits note — is signed «Server» instead of a string
  of zeros.
- A machine's bill of materials: the PDF and the Excel file are named like the CSV —
  `lkup-bom-<machine code>-<date>` — and the PDF and the printout end with the Total.
- Reports: the Downtime and Labour totals keep two decimals like their rows («0.01 h in total», not
  «0 h»), and an imported closed work order is explained in its own words: an import brings no
  status history, so it is dated by its Done time.
- No Start timer on a closed work order.
- Scan to start and Scan to close: when the camera cannot be opened the message says to allow it
  and scan again, instead of offering a code to type that the window has no field for.
- Vendor prices: a part's page lists its offers from several vendors — the vendor's part number,
  unit price, lead time and minimum order — and a manager marks one as preferred. The Reorder lines
  on the parts list and the part page then say whom to order from, at what price and how soon.
  The vendor page has a Price list; vendor-parts.csv exports and imports back (Settings → Vendors →
  Import prices).
- Vendor documents with an expiry: keep a vendor's certificate of insurance, licence or tax form
  with its file and the day it ends; the vendor page shows «Expires in N days» or «Expired», and the
  site's managers are reminded 30 days before.
- Several storerooms per site: managers add them in Settings → Storerooms (the first one stays the
  default). The part page shows the stock, the value and each storeroom's own minimum and maximum;
  Transfer… moves parts between storerooms (or, for a part of all sites, to another site); Receive,
  Adjust and Use a part… let you pick the storeroom; the parts list narrows to one storeroom; and
  Reports → Stock value gives the value of each storeroom with CSV, PDF and Excel. Phones on an older
  version keep taking parts from the default storeroom.
- A link for a contractor: on a work order, a manager taps Make a link (a vendor or a name, and how
  many days it works) and sends it. The contractor opens it in any browser without an account and
  sees that work order only — what to do, the machine, the checklist, photos and its documents —
  and can start it, answer the checklist, leave notes, add photos and mark it done. The timeline says
  «Acme Electric (contractor link)»; Revoke ends the link at once, and every use is in Settings →
  Security.
- An asset's value: record its purchase cost, date and expected life on the asset form, and the asset
  page shows its current value (straight line, month by month, never below zero) beside what its
  maintenance has cost so far. Reports has an Assets value block with CSV, PDF and Excel; the assets
  export and import carry the three new columns, and an asset template may carry the life.
- Floor plans: put an image of a hall or a line on its location page and pin the assets on it. Each
  pin lights up with the machine's state — running, open work or degraded, down — in the app's lamp
  colours (colour-blind lamps too); tap a pin to open the asset, pinch to zoom on the iPhone. Managers
  place and drag the pins.
- Tools check-in and check-out: a manager makes an asset a tool (Tools → Add tool) with a loan period;
  scan its label and tap Check out to me — offline too — or Check out… to lend it to someone for a
  work order with a due-back time, and Check in when it is back. The tool's page shows who has it
  since when and every checkout; Tools lists them all with Out now and Overdue, and exports. If two
  people check the same tool out while offline, both are kept: the tool reads «Out twice» and the
  later one sees a card under Sync → Needs attention to say who has it. A tool's next PM due shows
  beside it, so calibration is a PM schedule on the tool.
- Electronic records mode (21 CFR Part 11 ready), in Settings → Electronic records: a change of a
  done, closed or signed work order asks for a reason and keeps it; signing a checklist item asks
  for your password and says what the signature means (Performed by, Reviewed by, Approved by,
  Verified by — chosen in the checklist editor); admins export the audit trail of a work order or
  of a period as CSV or PDF. The help page lists what the plant itself still owns (validation,
  SOPs, training).
- Reserve parts for a work order: on the work order, Reserve a part… (or Reserve in Use the BOM…)
  holds parts for the job before anyone takes them. The part page shows Available — on hand minus
  what open work orders hold — and which work orders hold it, and Reorder counts what is available.
  Issue takes what is held; finishing or closing the work order releases the rest. Phones on an
  older version see on hand only, and what they take still counts against the reservation.
- «Did it help?»: when a work order made from a request is done, the person who reported it is asked
  in the bell and on the request — Yes, or No with a note, which opens a follow-up request linked to
  that work order. Someone who reported on the public page and left an email gets one message with
  a link that works once, for 14 days, without an account (only when email is set up). Reports
  gains «Did it help?» — the share of Yes by machine and by technician, for managers. An admin can
  turn it off under Settings → Organization. When a manager makes a contractor link for a vendor
  whose insurance is missing, expired or about to expire, the dialog now says so (the link is still
  made).
- Inventory counts: a manager starts a count of a storeroom (Parts → Counts), optionally only one
  part category or the bins that start with a few letters, and can make it blind so counters do not
  see the expected quantity. Counters scan part labels or type the codes on their phones — offline
  too — and each count keeps who counted what and when. Closing the count writes one «Counted»
  movement per difference; parts nobody counted stay as they are, and a part that was used or
  received after it was counted is flagged and keeps that movement instead of being overwritten.
- More in the bell: a purchase order waiting for approval tells the site's managers and admins, and
  so does a draft the server makes for parts below their minimum. A tool kept past its due-back
  time tells the person who has it and the site's managers, once per checkout (on Telegram too by
  default). What a contractor writes through their link is named «Acme Electric (contractor link)»
  in the notices, as on the timeline. The daily digest also counts vendor documents expiring
  within 30 days and tools overdue, each linked to its list (Settings → Vendors gains a Documents
  filter). The Telegram and email link of a vendor document reminder now opens the vendor.

## 0.16.0 — 2026-10-02

- Work order templates: start a new work order From template… and its title, description, type,
  priority, category, procedure, estimate, team and custom fields fill in — whatever you already
  typed stays. Managers keep templates in Settings → Templates or save a work order as one with
  Save as template…; a template is for one site or for all sites.
- The work order list filters by template, and the work orders export names the template.
- Parts for all sites: a manager can make one part record shared by every site (Site → All sites
  in the part form). Each site keeps its own stock in its own storeroom against the same minimum
  and maximum; the part page shows the stock by site, the parts list has an «All sites» chip and a
  Site filter, and low-stock notices name the site.
- Approvals: set an amount in Settings → Organization, and a work order expected to cost more waits
  for a manager before it starts — the technician taps Ask for approval, a manager at the site
  approves or rejects with a reason, and the work order goes back to where it was. Both sides are
  notified, and managers see «Waiting for approval» on Home and as a list filter.
- Your own hold reasons beside the built-in ones (Settings → Hold reasons, for one site or all
  sites): the Hold sheet offers them, and the card, the list and the export name them.
- A machine's bill of materials with quantities: the asset page's Bill of materials lists the parts the
  machine holds with how many, the stock, the cost and a total, with CSV, PDF, Excel and Print. On a
  work order, Use the BOM… takes every line at once (untick or change what was not used). Settings →
  Export has Bills of materials.
- Bulk edits: Select on the Work orders, PM and Assets lists puts a box on each row; change the
  status, assignee, team, priority, due date or category of many work orders at once, or the
  assignee, team, active / paused and interval of many PM schedules. The dialog says how many rows
  change and which are skipped and why before you apply.
- Bulk PM: pick machines on the Assets list and fill the schedule form once — each machine gets its
  own schedule at its site; a meter rule follows each machine's own counter of the same name.
- Technician load: each person has Hours per week (the organization's default is 40, over the
  working days you choose). The calendar's Team week shows «12.5 h of 40 h» with a bar under each
  name and the hours of each day — red when over — from the estimates of their open work orders
  (less the time already logged) and their planned PM, and the iPhone gets Team week as a list.
  Reports has a Technician load block for this week and the next three.
- Photo markup: open a photo on a work order or a request and press Mark up to draw an arrow, a
  circle, a rectangle, a free line or a text label on it in red, yellow, white or black, with Undo
  and Redo; on the iPhone one finger draws and two fingers zoom and move. Saving adds the marked-up
  photo beside the original (it stays) with a «Marked up» chip and Show original; it works offline.
- Work order import: bring the history of your old system in from a spreadsheet (Work orders →
  Import CSV). Done and closed work orders keep their old number, the dates they were reported and
  closed, the technician's hours and the costs; reports count them on those dates, nobody is
  notified and no stock moves. Importing the same file again updates what changed.
- Every import (assets, parts, work orders, PM) reads exports of MaintainX, UpKeep, Limble and Fiix:
  choose the Source and the columns match themselves; the page lists what it does not import. The
  column maps follow each vendor's published format and are not yet checked on real exports.
- Vendors: Settings → Vendors keeps who sold or services your machines and supplies your parts,
  with contacts, a filterable list, CSV import and export. An asset records its vendor, the last
  day of its warranty and a service contract; the asset page and every work order card of the
  asset show «Under warranty until …» with the vendor's phone and email one tap away.
- Managers are reminded 30 days before a warranty ends, and the daily digest counts warranties
  ending within 30 days. A part names its vendor, and the Reorder line says whom to order from.
- Your own downtime reasons beside the built-in ones (Settings → Downtime reasons, for one site or
  all sites), each marked planned or not — a planned one counts like «Planned stop» for
  availability and MTBF. The Machine stopped sheet and the report of a stopped machine offer them;
  the last stops, the history and the downtime export name them, and Reports groups downtime by
  asset or by reason.
- Asset templates: a new asset can start From template… — its kind, category, manufacturer, model,
  criticality and custom fields fill in, and it is created with the template's PM schedules
  (calendar or by a counter it adds to the machine) and its bill of materials. Managers keep them in
  Settings → Asset templates or save a machine as one with Save as template…; New assets from
  template… on the Assets list makes many machines at once from a pasted column of names.
- Certificates and skills: managers keep Skills in Settings and add each person's certificates
  (valid until a date, with a note and a scan) on the person page; People shows each person's skills,
  and everyone sees their own under Settings → My certificates. Work orders and PM schedules can list
  Required skills; assigning someone without a valid certificate shows a warning and still saves.
  The person and their managers are reminded 30 days before a certificate expires.
- Scan confirmation of presence: a work order or a PM schedule can ask for a scan of the machine's
  label before Start, before Done or both. Start then reads Scan to start and Done reads Scan to
  close — the camera opens and only that machine's label counts (a round's machines each before
  their answers). A work order closed without the scan (an older phone, a bulk change) says «Done
  without scan» on its card, in Reports and in the work orders export; a manager can confirm it by
  hand with a reason.
- Shifts: Settings → Shifts keeps each site's shifts (Day 07:00–15:30, Night 22:00–06:00 into the
  next morning, on the days you choose) and the roster — who is on which shift from when to when.
  A person on a shift is planned by its hours on its days (a night across a clock change counts its
  real 7 or 9 hours) and Team week greys their days off; Group by shift puts Team week under the
  shifts, on the iPhone too, and the manager's Home lists Who is on now.
- Station mode: an admin makes a tablet a station of a site (Settings → Devices → Make this a
  station). Operators and technicians of the site tap their name and enter their PIN, one at a
  time, and get a simple home — My work, Report a problem, Scan — with «Signed in: Ann · Sign out»
  on top. The station signs them out after 10 minutes without a touch (Settings → Devices →
  Stations) and 12 hours after sign-in at the latest; a PIN pad without names is an option. Signing
  in needs the server; the security log says who signed in on which station.
- Help on every page: the «?» beside a page's title opens a short guide to that page — what it is
  for, what you can do there and a tip — in English or Spanish, with All help and a search over
  every page's guide. The help is part of the app, so it opens offline too.
- Merge duplicate parts: on the part you keep, Merge duplicates… picks the copies (the same
  bearing made twice, or at two sites) and shows the stock per site before and after. Their stock,
  machines, components and site limits move to the kept part, their movements stay in the history,
  and a duplicate's page and label lead to the kept part; copies from two sites become one part for
  all sites.
- A part shared by all sites can have its own minimum and maximum at a site (Stock by site →
  Limits…); the lamps, Reorder, the parts list at that site, low-stock notices and the daily digest
  follow them.
- Receive… takes a delivery in packs: «In packs of 10», 3 packs at the pack's price — 30 come in at
  a tenth of the price each.
- Mail templates: in Settings → Mail templates an administrator changes the subject of each email
  notification and adds an opening paragraph, per kind and language, with the notification's own
  placeholders ({number}, {title}, {by}, …) and a preview with sample data. The facts and the link
  below stay as before; Reset to default brings the standard email back.
- Report builder: Reports → New report counts work orders, PM, downtime, parts movements, labour,
  requests or assets with the filters of their lists, groups them by up to two of site, asset,
  category, type, priority, status, reason, person, team, month, week or day, and shows a count, a
  sum or an average as a table, bars or a line — on the device, offline too. Save it, share it
  with the site's managers, export it as CSV, PDF or Excel.
- Reports by email on a schedule: on a saved report, Send by email… sends it every week or every
  month at a time you pick to managers and administrators — each gets a PDF and a CSV of the report
  in their own language. Settings → Scheduled reports lists the schedules; Send me a copy now mails
  it to you at once. Nothing is sent while email is not set up on the server.
- Dashboards: put saved reports and the Reports blocks on one page, arrange and share them; on a
  phone the tiles stack.
- A new plant starts simple: work orders, assets and requests are on, and everything else — PM,
  procedures, meters, documents, parts, teams, approvals, vendors, skills, shifts, stations, asset
  templates — waits in Settings → Modules, one switch and one line each, until you turn it on. A
  module that is off leaves the menus, pages, sections, Settings cards and help; nothing is
  deleted. A plant that already runs keeps everything on. Phones on iOS build 21 or older cannot
  save organization settings once the new switches exist; update the app.
- Every Reports block has PDF and Excel beside Export as CSV, with the period and the site on top.
- Template tails: an asset template can name a vendor, which a new asset from it takes; a work order
  template can ask for a scan at the machine, which a manager's new work order from it takes; merging
  duplicate parts also fixes the bills of materials of asset templates (quantities add up); a bulk
  hold offers your own hold reasons; the PM import reads a «require scan» column; and the work order
  list marks work done without the scan it asked for with «Without scan».
- Work order links: Link… on a work order card marks it as a duplicate of another, the parent or a
  child of another, or related to it (search by number or title). A duplicate shows «Duplicate of
  WO-12» with Close as duplicate; a parent shows how many of its children are done. Follow-ups made
  with Create follow-up show as related. The work order list filters by Has children / Is a
  duplicate, and the work orders export names the parent.
- Nested PM: a longer schedule can absorb shorter ones of the same machine (Absorbs on the PM
  form). In the week a monthly service and a weekly lube fall together there is one work order —
  the monthly, with the weekly's checklist added under its own heading — and the weekly's date is
  skipped as if done. The PM list marks the weekly «absorbed by Monthly service», and the calendar
  and Technician load no longer plan the date twice.

## 0.15.0 — 2026-10-02

- Managers and admins get a daily digest at 7:00 site time: open, overdue and due-today work
  orders, what was done yesterday, new requests, parts below minimum and PM work orders generated
  yesterday. Each number opens its filtered list. Off for Telegram and email until you switch it on.
- After an update the app says so once and opens What's new; Settings → About lists every version.
- A Feature status page (no sign-in needed) shows what is available, what is planned and for which
  release, and what is not planned. Core is free forever.
- A Viewer role: sees everything on their sites and changes nothing. Shows «View only» in the top bar.
- Roles per site: a person can be a manager at one site and an operator at another; every screen
  follows the role at the record's site.
- Teams: group people, assign a work order or a PM schedule to a team, see My teams on Home and the
  team week in the calendar. Team members are notified.
- Every list prints to PDF and exports to Excel with its current filters; Settings → Export also
  gives Excel files. Documents and Procedures got filters.
- Importing assets, parts and people can update existing records from the file instead of only
  adding new ones.
- The work order PDF shows checklist photos as thumbnails and prints any language, including
  Cyrillic and Greek.
- The organization logo appears on the public Report a problem page and in every email.
- An admin sets the largest file the plant accepts (1–200 MB, 25 by default) in Settings → Organization.
- Each phone or computer can cap how much space offline documents take (Documents → On this device).
- A new work order suggests a typical time from similar finished work orders (same schedule, procedure,
  asset or type) — press Use to take it.
- Parts have a maximum: the part page and the list show how many to reorder and flag stock over the
  maximum; the low-stock notification says how many to order.
- Find parts that have not moved for 90, 180 or 365 days, and a Stale stock report with their value.
- Search forgives typos and dashes: «berring» finds bearings, «6204 2rs» finds 6204-2RS — offline too.
- Count units (pc, pair, set, box, pack, roll) take whole numbers only; the unit field suggests common units.

## 0.14.0 — 2026-10-01

- Rounds: one work order over several assets, answered asset by asset, with skip and a reason; a
  failed asset gets its own corrective work order.
- A calendar of work orders and PM: week, month and team week, drag a work order to another day or
  person, and an agenda on the phone.
- A work order timer with Start timer, estimates on work orders and PM schedules, and labour by
  person and day in Reports.
- Forgot password? sends a one-time reset link by email.
- Requests get custom fields and a category; a category can name a responsible person who is told
  about new requests.
- A printable work order PDF with the logo and a QR code, a zip of PDFs from the list, and a
  Report a problem poster for each site or location.
- Unit prices to four decimal places and money to the cent in every CSV.
- A restricted document that is not a PDF stays inside the app.

## 0.13.3 — 2026-09-30

- After a locked iPhone the outbox no longer gets stuck as «LOCKED».
- The first checklist answer starts the work order.
- Needs attention shows cards in plain words with Open work order.
- Sync now gives up after a timeout and says the server is out of reach.
- A restricted PDF opens full screen on the iPhone; landscape gives the content the full height.

## 0.13.2 — 2026-09-30

- Settings → Appearance: Light, Auto, Dark and High contrast themes and color-blind friendly lamps,
  chosen per device, with Reset to default. Printouts stay light.
- A phone stays signed in to the server it came from, and a plant QR code is checked before the
  phone connects.

## 0.13.1 — 2026-09-29

- Fixes from the owner's phone check: a restricted PDF opens full screen and says it is online only,
  the work order page numbers only the items it shows, time worked in hours and minutes.
- Answering a checklist takes milliseconds even on a large plant.
- A change made of several steps is never sent half way.
- PM by meter accepts readings in any order, with units, and the meter page has its chart.
- A procedure in use is copied instead of moved; a meter a schedule follows cannot be deleted.
- Numbers in CSV files are plain numbers; procedures are in the export.

## 0.13.0 — 2026-09-29

- Restricted documents stay on the server, open online only with permission, and every opening is
  logged.
- A procedure library with sections, conditional items and a finger signature; an answered
  checklist is locked.
- PM by meter, with the meter's total, rate and a forecast of the next service.
- Failure codes, the five whys, and MTBF, MTTR and availability by machine.
- List filters and sorting kept in the address, saved views, CSV and print.
- From this version on, releases ship the Mac server and the iPhone app.

## 0.12.0 — 2026-09-28

- Work order and asset numbers follow the format set for the organization.
- A friendly error screen instead of a blank page, and a clear wait for the first sync.
- Records can be deleted from the app, with a reason.
- @mentions in comments, and admins are told when a device asks for access.
- A switch for every kind of notification.
- A failed checklist item can open a corrective work order.
- Parts can be switched off for the organization; asset cards show how complete they are.
- Sync conflicts are shown, follow-up work orders, and a component replacement saved as one step.
- Extra server names and addresses, and a trust profile for iPhone and Mac.

## 0.11.0 — 2026-09-28

- Spare parts and the storeroom: stock, minimums, labels and stock alerts; parts used on work orders.
- Component instances with serial numbers.
- Checklists with typed items (pass/fail, number with limits, text, photo, meter); an out-of-limits
  reading opens a work order.
- Meters, and importing PM schedules from a file.
- Scanning a label opens what fits your role.
- Helpers on work orders, labour and cost.
- Custom fields and fields required to close a work order.
- Reports, email notifications over your own mail server, and search.

## 0.10.0 — 2026-09-27

- A printed label opens the app straight from the phone's own camera.
- One scanner for the Scan button and the camera link.
- A PDF opens full screen.
- The app no longer stalls after a CSV import.

## 0.9.0 — 2026-09-27

- Documents and pinned manuals available offline.
- Categories for assets and work orders.
- Downtime with reasons, and the history of each asset.
- Export of your data.
- A home screen for managers.
- Server backups and a recovery keys file.
- A demo plant to try everything.

## 0.8.0 — 2026-09-26

- The app is laid out by role, with a large Scan button in the middle of the phone's tab bar.
- Lists show two lines per row on a phone.
- The phone app signs in correctly to a server on the local network.
- Due dates stay right on a day when the clock changes at midnight.

## 0.7.0 — 2026-09-26

- Work orders from the web, with Retry when something does not go through.
- Assets and locations with QR labels and CSV import.
- Requests with triage, and the public Report a problem page.
- Photos taken offline.
- New devices are approved in Settings.
- Notifications in the app and on Telegram.
- Calendar PM with checklists.
- The first Windows installer.
- Phones open the plant and invite QR codes from the camera.

## 0.6.1 — 2026-09-26

- The server builds again for Windows.

## 0.6.0 — 2026-09-26

- The Mac app is a regular application with a Dock icon, a main menu and a status window.
- The Mac app is signed and notarized, so it opens on any Mac without a warning.
- LineKeeper Up icons on every platform.

## 0.5.0 — 2026-09-26

- An eight-step setup assistant in the Mac app.
- Work orders on the phone, with status changes and Assigned to me.
- The invite in the plant QR code signs the phone in by itself.
- The server restarts cleanly after an update.

## 0.4.0 — 2026-09-25

- Administrators sign in with a password; sessions and an audit log.
- A first-run setup wizard.
- Settings for the server, security, people and the organization.
- Open web app in the Mac app signs the browser in.

## 0.3.0 — 2026-09-25

- The app tells you when it needs an update.
- Phones correct their clock against the server.
- A device that stays offline for 72 hours locks until it signs in online.
- A lost device can be forgotten.
- Phones sync in the background.
- Settings for the organization, people with invites, and devices.
- The first macOS menu bar app with backups.

## 0.2.0 — 2026-09-25

- Phones and the server sync: sign-in, a sync screen with Needs attention, and permissions by role.
- Phones trust your server on first connect.

## 0.1.0 — 2026-09-24

- The first build: a server with its own HTTPS certificate, the web app in English and Spanish, and
  the phone app shells.
