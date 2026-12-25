# Huge news: a message at once, and a phone call

When something enormous happens, the owner gets a Discord message through Nova's outbox, and for the very top a phone
call, by day and by night. Code: `server/huge-rule.js` (what counts), `server/huge.js` (watching, asking, sending),
`server/phonecall.js` (the call). Tests: `test/huge.test.js`.

## What counts
Four things only: a head of state or government killed, taken or overthrown; a state invading, declaring war on or newly
striking another; a nuclear weapon used, or an explosion at a nuclear site; one attack with 200 or more dead.

1. Every report is read as it comes in from its feed, before the triage queue (which takes about a quarter of an hour).
   Only flat statements in English count (other languages once translated): no plans, threats, denials, questions,
   anniversaries.
2. Reports of the same kind about the same country within 90 minutes are one story. One publisher is one voice, a copied
   headline is one report, a rumour is none.
3. Two states that were already striking each other are not news: three outlets, one of them solid, on each of two
   days of the last fourteen. An invasion is a story of its own, also while the strikes before it are still reported.
4. A model labels the headlines and may stop the story. When it calls it "serious" and not "historic", a second, differently
   put question must agree as well. It never words anything.

| | outlets | of them solid | wordings | also |
|---|---|---|---|---|
| message | 3 | 2 | 2 | the model agrees |
| call | 5 | 3 | 3 | the second question agrees, a large country or a nuclear weapon, no natural death, not disputed |

One story is one message and one call; strikes that become an invasion, or a leader taken, are told again without a second
call. Two good outlets calling it untrue: a short correction, never a call. At most 4 messages and 2 calls in 24 hours.
With the model away a message goes out only at 8 outlets, and the
phone rings only once the model is back and has said yes twice.

Admin page, card "Huge news": a switch for messages, one for calls, a test of each, and what was sent.
`HUGE_NEWS=false` turns all of it off.

## The phone call
Off until `HUGE_CALL_FILE` names a JSON file, kept outside the repo:
`{ "accountSid", "keySid", "keySecret", "from", "to" }`. The call goes to the number in the file and nowhere else, and says
fixed words with country names, never a headline.

What was compared (prices from the services' own pages, December 2026):

| | cost | rings at night |
|---|---|---|
| **Twilio** (chosen) | US number $1.15 a month, $0.014 a minute; first deposit $20 | a real call, so a contact may break through Do Not Disturb |
| Telnyx | number from $1 a month, from $0.002 a minute plus SIP | the same |
| ntfy | Supporter $5 or Pro $10 a month | a real call, few a month |
| healthchecks.io | $20 a month | a real call |
| Pushover | $4.99 once | no call: an alarm that repeats |
| CallMeBot, Nova's Discord ring | free | an app call, which silent mode can hide |

To switch it on: open a Twilio account and upgrade it, buy a number, make a restricted key that may only create and read
calls, put the five values into the file, save the number as a contact that may break through Do Not Disturb (iPhone:
Ringtone, Emergency Bypass; Android: starred contacts), restart, press "Ring me now".
