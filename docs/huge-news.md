# Huge news: a message at once, and a call on Discord

When something enormous happens, the owner gets a Discord message through Nova's outbox, and for the very top a call
on Discord, by day and by night. Code: `server/huge-rule.js` (what counts), `server/huge.js` (watching, asking, sending),
`server/discordcall.js` (the call). Tests: `test/huge.test.js`.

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
call comes only once the model is back and has said yes twice.

Admin page, card "Huge news": a switch for messages, one for calls, a test of each, and what was sent.
`HUGE_NEWS=false` turns all of it off.

## The call
Nova rings the owner's Discord, the same way as for a reminder: `server/discordcall.js` adds one reminder that is due now to
the list her Discord bridge keeps. The bridge posts it in the owner's DM, rings that DM once (40 seconds), says it when the
owner picks up, and leaves. It costs nothing and needs no account.

The words are fixed, with country names, never a headline. A call the bridge has not taken within 30 minutes is withdrawn.
Discord rings like any app call: whether it sounds at night depends on the phone's Do Not Disturb settings for Discord.
