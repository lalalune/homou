export const emailWorker = (address: string) => `export default {
  async email(message, env) {
    const status = await fetch('${address}', {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', 'X-Homou-Webhook-Secret': env.HOMOU_WEBHOOK_SECRET },
      body: await new Response(message.raw).arrayBuffer(),
    }).then(res => res.json()).then(answer => answer.status).catch(() => null)
    if (status !== 'stored') await message.forward(env.YOUR_INBOX)
  },
}`
