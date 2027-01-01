export const SMTP_SUPPORTED = false

const nothing = async (): Promise<never> => { throw new Error('Cloudflare opens no connection to a mail server') }
export const verifySmtp = nothing, sendSmtp = nothing, verifyImap = nothing, pollImap = nothing
