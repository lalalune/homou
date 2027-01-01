import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { db, notifications } from '../server/db/index.ts'
import { seed } from '../server/db/seed.ts'
import { eventsSettled, onEvent } from '../server/lib/bus.ts'
import { minorSaysStop, saysMinor } from '../server/lib/no-more.ts'
import { setSetting } from '../server/lib/settings.ts'
import { withoutQuote } from '../server/providers/mail-kind.ts'
import { consentFor } from '../server/services/consent.ts'
import { createContact, getContact } from '../server/services/contacts.ts'
import { receiveMessage, saysNoTexts, sendMessage } from '../server/services/messages.ts'
import { asksToStop } from '../server/workflows/answers.ts'
import { enrollAs } from '../server/workflows/engine.ts'
import { getRun } from '../server/workflows/runs.ts'
import { createWorkflow, publish } from '../server/workflows/store.ts'

let n = 0
const person = () => createContact({ name: 'Maya Chen', phone: `+1415777${String(1000 + ++n)}`, email: `maya${n}@example.com` })
const text = (from: string, body: string) => receiveMessage({ channel: 'sms', from, body, provider: 'twilio', providerId: `SM${++n}` })
const mail = (from: string, body: string) => receiveMessage({ channel: 'email', from, subject: 'Re: Hello', body, provider: 'gmail', providerId: `GM${++n}` })
const read = (say: (text: string) => boolean, list: string[], as: boolean) => { for (const s of list) expect([s, say(s)]).toEqual([s, as]) }

beforeAll(() => { seed(); setSetting('practice_mode', true) })

describe('no more, in their own words', () => {
  it('hears it in a text', () => {
    read(saysNoTexts, ['please stop', 'Stop please!', 'STOP STOP', 'Hey, stop', 'No longer interested, please stop', 'Can you please stop?', 'Stop!!! 😡', 'Wrong number, stop', 'Stop texting', 'Stop all messages', 'please stop with the messages', 'Stop sending me stuff', 'unsubscribe me', 'Please unsubscribe', 'Remove me', 'Please remove my number', 'Delete my number', 'Lose my number', 'Leave me alone', "I don't want these texts", 'I don’t want any more texts from you', 'I no longer wish to receive these messages', 'Do not text', 'No more messages', 'Can I opt out of these?', 'Bitte abmelden', 'Darme de baja', 'No me escriban más', 'Hi Sam, please stop', 'I told you no. Please stop.', 'How did you get my number? Stop texting me', 'Remove this number from your database', "I'd like to opt out of these texts"], true)
    read(saysNoTexts, ['please stop by tomorrow', 'Cancel my appointment', "Don't stop now, this is great", 'I cannot stop thinking about it', 'The bus stop', 'Remove my number from the order form and use this one', 'Please remove me from the Saturday slot', 'Did you stop the messages?', "I'll stop texting now, driving", "I don't want texts after 9 pm", 'Go to the light, stop, then turn left', 'Can you remove the old photo?', 'I have no more messages', 'Thanks for reaching out to Acme! Reply STOP to opt out.', 'Reply HELP for help or STOP to unsubscribe.', 'Text STOP to end. Msg rates apply', 'Please do not call, just text me', 'Cancel it please', 'Remove it please'], false)
    read(saysNoTexts, ['Haha, stop it 😂', 'Stop it 😂', 'Aww, stop it', 'Stop! That sounds amazing', 'Stop, that is too expensive, what about 200?', 'When you see the gate, please stop', 'Remove my number, use this one', 'Remove my number. Use 415 555 0123 instead.', 'Did you remove my number?', 'Why did you unsubscribe me?', 'My clients do not text.', "My kids won't leave me alone today, can we do Friday?", "Don't text, I'm in a meeting", "I don't want texts, I want a call. When can we talk?", 'To stop texts, reply STOP', 'Reply STOP to end messages. HELP for help', 'Click here to be removed from the list', "Don't want to receive these texts? Reply STOP"], false)
  })
  it('hears it in an email, and in a long one only as a whole sentence', () => {
    const long = (end: string) => `Hi there, thank you for reaching out about your services last week and for sending the note after it. We looked at it with the operations group and already have a partner under a contract of several years. We will not be changing that any time soon, and we want to keep our inbox clear. ${end}`
    read(asksToStop, ['Please stop these emails', 'Thanks, but please stop.', 'I would like to be removed from your mailing list', 'We no longer wish to receive these emails', 'No longer interested in receiving emails from you', "We don't want to hear from you again", 'How do I unsubscribe?', 'Please remove me from your mailing\nlist.', long('Please unsubscribe me from your list and do not email me again.'), long('Please remove us from your mailing list.'), 'Wrong person, please stop.\nSam', long('Please stop.'), long('We no longer wish to receive your emails.'), long('Please remove us from your list, we have what we need.')], true)
    read(asksToStop, [long('Can we stop by next month?'), long('Our customers unsubscribe from newsletters all the time, which tool do you use?'), 'We help people who no longer want to receive emails from shops. Interested?', "Sounds good!\n\nIf you no longer wish to receive these emails, click here.", "I don't want your emails to land in spam, which address do you use?", 'You can stop the search, we found it', "Yes, interested. Don't call, email is best.", 'Please do not call before 5pm, I am at work. Tuesday works.', "Don't call it a discount please, but yes let's go ahead.", 'We use DNC lists too, can you support that?'], false)
    read(asksToStop, ["Please remove my number, email only. Let's go ahead with the order.", "Delete my number, I only use email. Yes, let's meet.", "I don't want newsletters, I want a quote. Can you send me one?", "What happens with people who don't want to hear from you?", 'Our customers do not write. They call.'], false)
  })
  it('tells a clear request from one that only sounds like it', () => {
    read(saysMinor, ['You are texting a minor. This is illegal.', 'You are texting a minor. Stop now or I call the police.', 'This number belongs to a minor. Remove it from your list.', 'This phone belongs to a child. Please take it off your list', "This is my child's phone, please remove the number", "This is my kid's phone. Stop texting", "I'm 16\nSent from my iPhone", "I'm 14.\nMaya", "Hi, I'm 14.\nThanks,\nMaya", "I'm 16", "I'm a 15 year old girl", 'You’re texting a 12 year old', 'Stop texting a minor!', "I'm under 18", 'i am a minor'], true)
    read(saysMinor, ["I'm a 12 year old's mom, can we book lessons?", "I am a 16 year old's mother. Yes, please send the quote", "I'm under 18% margin", 'Are you texting a minor?', 'Do you know if this number belongs to a child?', "This is my kid's phone, mine is broken. Send me the quote.", "This is my child's email. Please sign her up for the camp", "I'm 10, max 15 minutes away", 'You are texting a child psychologist, how can I help?', 'I am a minority owner', "I'm in high school, teaching math", "Here is my kid's email for the signup", "You're texting a minor league coach", 'The phone is for my kid', "I'm 5\nmiles away", 'We sell phones for a child or a teen'], false)
    read(saysNoTexts, ["I don't want texts", "I don't want texts from you", "I don't want text messages", 'I no longer want texts', 'Can I be removed from your list?', 'Enough. Stop.', 'Please opt me out of all texts', 'Go away and leave me alone', 'Please stop', "I don't want any texts"], true)
    read(saysNoTexts, ["I don't want texts, I want a call", "I don't want texts after 9 pm", 'Haha, stop it 😂', 'Stop! That sounds amazing', 'Remove my number, use this one', 'Can I be removed from the Saturday slot?', "That's enough, thanks! See you Monday", 'Do people opt out of texts often?', 'I do want texts', 'Go away? We leave Friday, yes'], false)
    read(asksToStop, ["I don't want emails", "We don't want emails", 'I no longer want emails', 'Can I be removed from your list?', "I don't want these emails"], true)
    read(asksToStop, ["Our clients don't want emails, they want calls. Can you do that?", "I don't want emails, call me. Yes let's go.", 'Please remove my number, email only. Yes.', 'Can we be removed from the Tuesday slot?', "Yes, sounds great.\nSam\nDon't want to receive these emails? Unsubscribe here."], false)
  })
  it('is not the line about emails below their name', () => {
    read(asksToStop, ["Don't want to receive these emails? Unsubscribe here.", 'No longer want to receive these emails? Click here.', 'Unsubscribe', 'To be removed from this list, reply REMOVE', 'Click here to stop these emails.'].map(line => `Yes, sounds great, let's talk Tuesday.\nSam Miller\nAcme Inc.\n${line}`), false)
  })
  it('is quick with a long text that repeats itself', () => {
    const at = performance.now()
    for (const s of ['no ', 'please ', 'i told you no ', 'stop, ', "i don't want any more ", "i'm a kid and so please "]) { asksToStop(s.repeat(1000)); saysMinor(s.repeat(1000)) }
    expect(performance.now() - at).toBeLessThan(5000)
  })
  it('leaves a customer alone who jokes, changes a number or says yes', () => {
    const c = person()
    for (const s of ['Haha, stop it 😂', 'Stop! That sounds amazing', 'Remove my number, use this one', "I'm 10, max 15 minutes away"]) text(c.phone!, s)
    mail(c.email!, "This is my child's email. Please sign her up for the camp")
    expect(getContact(c.id).dnd).toEqual({})
    expect(consentFor(c.id, c.phone!)).not.toMatchObject({ state: 'stopped' })
    db.delete(notifications).run()
  })
  it('turns texts off for good until they write START', async () => {
    const c = person()
    text(c.phone!, 'Please stop, wrong number')
    expect(getContact(c.id).dnd).toMatchObject({ sms: true })
    expect(consentFor(c.id, c.phone!)).toMatchObject({ state: 'stopped' })
    await expect(sendMessage({ contactId: c.id, channel: 'sms', body: 'Hi again' })).rejects.toMatchObject({ code: 'dnd' })
    text(c.phone!, 'START')
    expect(getContact(c.id).dnd.sms).toBeFalsy()
  })
})

describe('what stands below a reply', () => {
  const footer = 'Hi Anna, a quick question.\nReply STOP to opt out.'
  it.each([
    ['Gmail', 'On Mon, Dec 21, 2026 at 9:00 AM Sam <sam@example.com> wrote:'],
    ['Gmail in German', 'Am Mo., 21. Dez. 2026 um 10:00 Uhr schrieb Sam <sam@example.com>:'],
    ['Gmail in French', 'Le lun. 21 déc. 2026 à 10:00, Sam <sam@example.com> a écrit :'],
    ['Gmail in Spanish', 'El lun, 21 dic 2026 a las 10:00, Sam (<sam@example.com>) escribió:'],
    ['Gmail in Italian', 'Il giorno lun 21 dic 2026 alle ore 10:00 Sam <sam@example.com> ha scritto:'],
    ['Gmail in Dutch', 'Op ma 21 dec 2026 om 10:00 schreef Sam <sam@example.com>:'],
    ['Outlook', 'From: Sam <sam@example.com>\nSent: Monday, December 21, 2026 9:00 AM'],
    ['Outlook in German', 'Von: Sam <sam@example.com>\nGesendet: Montag, 21. Dezember 2026 10:00'],
  ])('is not taken for their own words: %s', (_, line) => {
    expect(withoutQuote(`Yes, gladly!\n\n${line}\n\n${footer}`)).toBe('Yes, gladly!')
    expect(asksToStop(`Yes, gladly!\n${line}\n${footer}`)).toBe(false)
    expect(asksToStop(`Please stop.\n${line}\n${footer}`)).toBe(true)
  })
  it('leaves a sentence alone that only looks like one', () => {
    for (const s of ['Guten Tag\nAm Montag schrieb ich Ihnen:\nBitte rufen Sie an', 'Hola\nEl cliente escribió:\nmañana no']) expect(withoutQuote(s)).toBe(s)
  })
})

describe('somebody who may be a minor', () => {
  it('is nobody who sends a newsletter with a story in it', () => {
    const c = person()
    receiveMessage({ channel: 'email', from: c.email!, subject: 'Our stories', body: '"I am 15 years old and I love this camp."', provider: 'gmail', providerId: `GM${++n}`, bulk: true })
    expect(getContact(c.id).dnd).toEqual({})
  })
  it('is heard when they say so, or whose phone it is', () => {
    read(saysMinor, ['I am 15 years old', "I'm 14 y/o please stop", "I'm a 15 year old girl", 'Sorry, I am a minor', "I'm a minor and my parents don't know", 'I’m 12', 'I am only 16, ask my mom', 'I am under 18', 'I am under the age of 18', "I'm not 18 yet", 'I am just a kid', "i'm 15 lol", "I'm 15 btw", "I'm 15 I don't want this", "I'm a teen", 'This is a minor'], true)
    read(saysMinor, ["I'm in middle school", "I'm in high school right now", "I'm in high school i dont need a loan", "I'm in highschool", "I'm a high school student", "I'm in 8th grade"], true)
    read(saysMinor, ["This is my 15-year-old son's cell", "This is my kid's phone", "This number is my child's phone", 'This phone belongs to a 13 year old', 'Stop texting my 14-year-old daughter', 'Please stop calling and texting my 13-year-old son', "You're texting my kid's phone", "This is my kid's phone, please stop", 'You are texting a child', "You've been texting a minor."], true)
  })
  it('is no grown-up who works with children, has some, or names a number', () => {
    read(saysMinor, ['I am in high school administration', "I'm in high school sports marketing", "I'm a high school student teacher", 'I am a minority business owner. Yes, please send me the pricing.', "I'm a child psychologist", 'I am a child and family therapist', "I'm a child, youth and family counselor", "I'm a childcare provider", "I'm a kidney donor", 'I am a minor league coach', 'That is a minor problem', "I'm a kid at heart", 'We are calling a child care center', 'When contacting a minor, do we need consent?', "Do you need consent if you're texting a minor?", "I'm a child and school psychologist", "I'm a teen and young adult librarian", "I'm in high school, teaching math. Can we talk after 4?", "I'm in high school. I teach math there, can we talk after 4?", "I'm not 18, I'm 45 and have a bad back"], false)
    read(saysMinor, ["Here is my kid's email for the signup", "This is my kid's email for the signup", "My child's phone number is on the form", "Can you send it to my kid's email?", 'The other email belongs to my kid', 'The phone is for my kid, which one do you recommend?', "I'm texting my kid, one sec", 'Thanks for calling my kid, he loved it', 'Looking for lessons for my 16 y/o daughter.', 'My 12-year-old son loves soccer, can we book a family tour?', 'My kid is in high school', "This is my child's email. Please sign her up for the camp", "This is my kid's phone, mine is broken. Send me the quote.", "You're texting my kid's phone, use 415 555 0123 for me."], false)
    read(saysMinor, ["I'm 10, 15 minutes away", "I'm 10, maybe 15 minutes away", "I'm 10, max 15 minutes away", "I'm 10, maybe 20 out", "I'm 10, 15 out", "I'm 10, or so minutes away", "I'm 10, I'll be right there", "I'm 10. Traffic is bad, maybe 15 minutes", "I'm 10 minutes away", "I'm 8 or 9 minutes away", "I'm 10.5 miles away", "I'm 15,000 over budget", "I'm under 18k for the budget", 'I am 12 weeks pregnant', 'I am 18', "I'm not 18 anymore", 'I am 25 years old and interested in a quote.', 'I have a 10-year-old car to trade in.', "I am a 10-year-old company's owner", 'We have 15 years in business'], false)
  })
  it('is told apart from one who also wants it to stop', () => {
    read(minorSaysStop, ["I'm 14 y/o please stop", 'You are texting a minor. Stop now or I call the police.', 'This number belongs to a minor. Remove it from your list.', 'This phone belongs to a child. Please take it off your list', "This is my child's phone, please remove the number", 'Stop texting my 14-year-old daughter', "I'm 15 I don't want this", "I'm 13, leave me alone", "I'm 12. Don't text me", "I'm 14, don't text me", 'This is my kid\'s phone, take her off your list'], true)
    read(minorSaysStop, ["I'm 16", "I'm 16 years old, can I stop by after school?", "Sounds good! I'm 15, is that ok?", "I'm 16 years old and want to join the gym", "I'm 16, don't text me before 3, I'm in class", "I'm 15, my mom will call you", "This is my 15-year-old son's cell"], false)
  })
  it.each([['sms', false], ['email', false], ['sms', true], ['email', true]] as const)('ends automations after saying so by %s, and you hear about it. Asked to stop: %s', async (channel, stops) => {
    const { id } = createWorkflow({ name: 'Check in', graph: { triggers: [{ id: 't', type: 'manual', config: {} }], steps: [{ id: 'w', type: 'wait', config: { mode: 'duration', duration: { amount: 60, unit: 'minutes' } } }] } }), live = publish(id)
    const c = person(), other = person(), start = (contactId: string) => { const made = enrollAs(live, { contactId }, { type: 'manual' }); return 'run' in made ? made.run!.id : '' }
    const [theirs, others] = [start(c.id), start(other.id)], heard: (string | null | undefined)[] = []
    onEvent(e => { if (e.type === 'message.received') heard.push(e.contactId) })
    if (channel === 'sms') text(c.phone!, stops ? 'Stop texting my 15-year-old son' : "This is my 15-year-old son's cell"); else mail(c.email!, stops ? 'I am 15 years old, please stop' : 'I am 15 years old, who is this?')
    await eventsSettled()
    expect(getContact(c.id).dnd).toEqual(stops ? { all: true } : {})
    expect(getRun(theirs)).toMatchObject({ status: 'removed', outcome: 'stopped', reason: 'They may be a minor' })
    expect(['active', 'waiting']).toContain(getRun(others)!.status)
    expect(heard).not.toContain(c.id)
    if (stops) for (const by of ['sms', 'email'] as const) await expect(sendMessage({ contactId: c.id, channel: by, body: 'Hi', subject: 'Hi' })).rejects.toMatchObject({ code: 'dnd' })
    expect(db.select().from(notifications).where(eq(notifications.title, 'Maya Chen may be a minor')).all().at(-1)?.body).toContain(`Automations have stopped for them${stops ? ' and do not disturb is on' : ''}. They wrote`)
    db.delete(notifications).run()
  })
})
