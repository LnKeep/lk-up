LineKeeper Up for Linux
=======================

One binary, `lkup`, runs the plant's maintenance server as the systemd service "lkup". This archive
holds the binary for one architecture, the installer and the unit; the .deb packages do the same
through apt on Debian and Ubuntu.

Install or update (an update keeps the data, the certificate authority and the trust):

    sudo ./install.sh --from ./lkup

The installer creates the user and group `lkup`, the data directory /var/lib/lkup (0750), installs
/opt/lkup/lkup (with the command `lkup` on the PATH: /usr/local/bin/lkup) and
/etc/systemd/system/lkup.service, starts the service, waits for it, adds the
plant's certificate authority to this PC's system store, Firefox's policy and your Chrome database
(libnss3-tools), opens TCP 8420 in ufw or firewalld when one is active, and prints the first
administrator invite once.

Then, one of:

    sudo lkup setup                      the eight-step setup in this terminal (no desktop needed)
    LineKeeper Up Assistant              the tray application (the lkup-assistant .deb)
    https://127.0.0.1:8420/sign-in       the web app; choose "Invite code" and type the invite

Phones on the same network open https://<this PC>.local:8420/ (avahi-daemon) or the LAN address,
and scan the plant QR under Settings -> Server. The certificate for browsers on other computers is
on https://<address>:8420/trust.

Service:   sudo systemctl status lkup       Logs:   sudo journalctl -u lkup -f
Data:      /var/lib/lkup                    Backups: /var/lib/lkup/backups (and the folder chosen in Settings -> Server)
Backup:    sudo lkup backup --profile snapshot          Keys: sudo lkup backup --profile keys --to <file>
Uninstall: sudo ./install.sh --uninstall    (the service and the program go; the data stays)

Another port or an extra name for the certificate: `sudo systemctl edit lkup` and add
    [Service]
    Environment=LKUP_PORT=8443
    Environment=LKUP_EXTRA_SANS=plant.example.com
then `sudo systemctl restart lkup` (and open the new port in the firewall).
