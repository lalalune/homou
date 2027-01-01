import parsePhoneNumber from 'libphonenumber-js'

export function phoneText(e164: string | null | undefined) {
  const parsed = e164 ? parsePhoneNumber(e164) : null
  return (parsed?.countryCallingCode === '1' ? parsed.formatNational() : parsed?.formatInternational()) ?? e164 ?? ''
}
