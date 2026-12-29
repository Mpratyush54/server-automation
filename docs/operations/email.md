# Email

Cairn can email people when they are given an account, when a deploy fails and when an alert fires. Email is off until an admin sets up a mail server.

## Set up email

1. Open **Settings > Email**. Only admins see this tab.
2. Pick a **Service**. Cairn fills in the server, port and encryption. Pick **Other SMTP server** for anything else.
3. Enter the **Sign-in** username and password for the mail server. The password is stored encrypted and never shown again. Leave it blank later to keep it. If you change the server, port or username, enter the password again.
4. Enter the **Sender**: the from address, a name (for example `Cairn`) and, if you want, a reply-to address.
5. Choose **Save**. You are asked for a two-factor code if you have not confirmed one in the last 15 minutes.
6. Choose **Send test email**. The test goes to your own address. The page shows when the last email was sent and whether it worked.

Saving, turning email off and sending a test are recorded in the audit log (`settings.email.created`, `settings.email.updated`, `settings.email.removed`, `settings.email.test`). The password is never written to the audit log or to Cairn's logs.

**Records to add** lists the DNS records your sender domain needs so that mail is not marked as spam. See [DNS records](#dns-records).

## Amazon SES

1. In the AWS console, open **Amazon SES** in the region you want to send from.
2. Under **Verified identities**, add your domain (for example `example.com`) and add the DKIM records SES shows you at your DNS provider.
3. Under **SMTP settings**, choose **Create SMTP credentials**. Keep the SMTP username and password. These are not your AWS access keys.
4. If your account is in the SES sandbox, you can only send to verified addresses. Ask AWS for production access before you invite people.
5. In Cairn, open **Settings > Email**, pick **Amazon SES** and your region. The server becomes `email-smtp.<region>.amazonaws.com`, port 587, STARTTLS.
6. Enter the SMTP username and password, a from address on your verified domain, and choose **Save**, then **Send test email**.

### SES DNS records

- **DKIM**: SES gives you three CNAME records (`<token>._domainkey.example.com` pointing to `<token>.dkim.amazonses.com`). Copy them from the SES console: **Verified identities > your domain > DKIM**. Cairn can't work these out for you.
- **SPF**: a TXT record on your domain, `v=spf1 include:amazonses.com ~all`. If the domain already has an SPF record, add the `include:` to it. A domain must have only one SPF record.
- **Custom MAIL FROM** (optional, recommended): in SES set `mail.example.com` as the MAIL FROM domain, then add an MX record `mail.example.com` with value `10 feedback-smtp.<region>.amazonses.com` and a TXT record `mail.example.com` with `v=spf1 include:amazonses.com ~all`.
- **DMARC** (optional): a TXT record `_dmarc.example.com` with `v=DMARC1; p=none; rua=mailto:postmaster@example.com`. Start with `p=none` and tighten it once reports look right.

## Other services

| Service | Server | Username |
|---|---|---|
| SendGrid | `smtp.sendgrid.net:587` | `apikey`, with an API key as the password |
| Mailgun | `smtp.mailgun.org:587` | Your SMTP login, for example `postmaster@mg.example.com` |
| Postmark | `smtp.postmarkapp.com:587` | A server API token (as username and password) |
| Resend | `smtp.resend.com:587` | `resend`, with an API key as the password |
| Google Workspace | `smtp.gmail.com:587` | Your address, with an app password |
| Microsoft 365 | `smtp.office365.com:587` | Your address. SMTP AUTH must be allowed for the mailbox |

**Encryption**: STARTTLS on port 587 works for most services. TLS is for port 465. **None** sends without requiring encryption; use it only for a mail relay on the same network.

## Set email with environment variables

Operators can set email on the server instead of in the portal. Cairn reads these variables when the API starts:

| Variable | Default | Meaning |
|---|---|---|
| `SMTP_HOST` | | Mail server host. Required, unless `SMTP_PROVIDER=ses` |
| `SMTP_PROVIDER` | | `ses` builds the host from `SMTP_AWS_REGION` |
| `SMTP_AWS_REGION` | `us-east-1` | SES region, with `SMTP_PROVIDER=ses` |
| `SMTP_PORT` | `587` (`465` with `SMTP_TLS=tls`) | Port |
| `SMTP_TLS` | `starttls` (`tls` on port 465) | `starttls`, `tls` or `none` |
| `SMTP_USER` | | Username. For SES, the SES SMTP username |
| `SMTP_PASS` | | Password. For SES, the SES SMTP password |
| `SMTP_FROM_EMAIL` | | From address. Required |
| `SMTP_FROM_NAME` | `Cairn` | From name |
| `SMTP_REPLY_TO` | | Reply-to address |
| `SMTP_CONFIG_MODE` | `override` | `override` or `seed`, see below |

Email is set by environment variables only when both a host (or `SMTP_PROVIDER=ses`) and `SMTP_FROM_EMAIL` are set.

### Which settings win

1. **Environment variables, `SMTP_CONFIG_MODE=override`** (the default): the variables are used. **Settings > Email** shows them read-only, without the password, and saving there is refused.
2. **Settings > Email**: used when the variables are not set, or with `SMTP_CONFIG_MODE=seed`.
3. **Nothing set**: email is off. Invites, deploy and alert emails are skipped.

With `SMTP_CONFIG_MODE=seed`, the API copies the variables into **Settings > Email** once, at start, only if no email settings are saved yet. After that the portal is in charge and the variables are ignored.

Keep `SMTP_PASS` in a Kubernetes Secret, not in a plain ConfigMap.

## What Cairn sends

| Email | Who gets it |
|---|---|
| Sign-in link | A new person, when the admin creating the account ticks **Email them a sign-in link**. It has the sign-in address and username, never the password |
| Deploy failed | The person who started the deploy, and people who turned on **Any deploy fails in my projects**: project members, admins and DevOps users |
| Deploy finished | People who turned on **Deploys finish in my projects**: project members, admins and DevOps users |
| Alerts | The addresses on an `email` alert channel. A channel with **project members** also emails members who keep **Alerts** on |
| Test email | The admin who chose **Send test email** |

Each person chooses under **Profile > Email me when**:

| Choice | Default |
|---|---|
| My deploys fail | On |
| Any deploy fails in my projects | Off |
| Deploys finish in my projects | Off |
| Alerts | On |

Admins and DevOps users can open every project, so for deploy emails every project counts as theirs. Deactivated accounts get no email. Addresses typed on an alert channel always get its emails; the alert choice applies to project members only.

Every email has a plain-text part and a simple HTML part.

## Sending, retries and limits

- Email goes through one queue per API process, one message at a time.
- **Rate limit**: `MAIL_RATE_PER_MINUTE` (default 30) per API process. Extra messages wait.
- **Queue size**: `MAIL_QUEUE_MAX` (default 500). When it is full, new messages are dropped and logged.
- **Timeout**: `MAIL_TIMEOUT_MS` (default 15 s) for each send.
- **Retry**: at most one, after `MAIL_RETRY_DELAY_MS` (default 5 s), and only when the server cannot have accepted the message: it could not be reached before the message was sent, or it answered with a temporary 4xx code. There is no retry after the server accepted the message, on a 5xx answer, on a sign-in failure, or on a timeout while the message was being sent, so nobody gets the same email twice.
- Alert emails use the alert delivery retries (see [Get alerts](alerting.md)) with the same rule about accepted messages.
- Logs show the kind of email, the number of recipients and the error code. They never show passwords, message text or links.

## DNS records

**Settings > Email > Records to add** lists what your sender domain needs, based on the current settings:

| Record | Needed for |
|---|---|
| SPF (TXT on the sender domain) | Lets your mail service send as your domain |
| DKIM | Signs mail so receivers trust it. Values come from your mail service (for SES, from the SES console) |
| Custom MAIL FROM (SES, optional) | Bounces go to SES and SPF lines up with your domain |
| DMARC (optional) | Tells receivers what to do with mail that fails SPF and DKIM |

## API

| Method and path | Who | What |
|---|---|---|
| `GET /api/settings/email` | Admin | Settings without the password, where they come from (`env`, `database` or `none`), last send status, presets and DNS records |
| `PUT /api/settings/email` | Admin, recent two-factor | Save. Fields: `host` or `region`, `port`, `tlsMode`, `username`, `password` (blank keeps it unless `host`, `port` or `username` changed, which returns `400 smtp_password_required`; `clearPassword: true` removes it), `fromEmail`, `fromName`, `replyTo` |
| `DELETE /api/settings/email` | Admin, recent two-factor | Turn email off |
| `POST /api/settings/email/test` | Admin | Send a test to your own address |
| `GET`, `PUT /api/users/me/notification-prefs` | Anyone signed in | Your own email choices |

The older `/api/settings/smtp` endpoints were removed: they let DevOps users change the mail server without an admin role or a two-factor confirmation. Use `/api/settings/email`. Servers saved through the old endpoints keep working: the default one is what **Settings > Email** shows.

## Troubleshooting

| Last send shows | Try |
|---|---|
| `Invalid login` or `535` | Check the username and password. For SES, use the SMTP credentials, not AWS access keys |
| `Email address is not verified` (SES) | Your SES account is in the sandbox, or the from address is not on a verified domain |
| Connection timed out | The server can't reach the mail host on that port. Some cloud providers block port 25 and sometimes 587: try 465 with TLS, or ask the provider |
| Mail arrives as spam | Add the SPF, DKIM and DMARC records from **Records to add** |
