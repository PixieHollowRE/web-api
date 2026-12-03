const Account = require('../db/models/Account')

const MAX_LENGTH = 16
// off: a D-Name may contain the part of the e-mail before the @
const BLOCK_EMAIL_IN_DNAME = false
// Guest##### is what unnamed players show as, so nobody may pick one
const RESERVED = /^guest[-_]?\d*$/i

// the same rules the original D-Name panel listed (web/xml/panels/dname.xml)
function dnameProblem (name, account) {
  if (!name) return 'DNAME_BLANK'
  if (name.length > MAX_LENGTH) return 'DNAME_TOO_LONG'
  if (!/^[A-Za-z0-9]/.test(name)) return 'DNAME_FIRST_CHARACTER'
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return 'DNAME_CHARACTERS'
  if ((name.match(/[A-Za-z]/g) || []).length < 2) return 'DNAME_LETTERS'
  if (!/[aeiouy]/i.test(name)) return 'DNAME_VOWEL'
  if (/\d{5,}$/.test(name)) return 'DNAME_NUMBERS'
  if (RESERVED.test(name)) return 'DNAME_RESERVED'
  // their old public name already, so the privacy rules below don't apply
  if (keepsAccountId(name, account)) return null

  const lower = name.toLowerCase()
  if (account.username && lower.includes(account.username.toLowerCase())) return 'DNAME_ACCOUNT_NAME'

  if (BLOCK_EMAIL_IN_DNAME) {
    const mailbox = String(account.email || '').split('@')[0].toLowerCase()
    if (mailbox.length >= 3 && lower.includes(mailbox)) return 'DNAME_EMAIL'
  }

  return null
}

// any capitals are fine: Account IDs were stored in lowercase
function keepsAccountId (name, account) {
  return Boolean(account.dnameLegacyName) && name.toLowerCase() === account.dnameLegacyName
}

// the old Account ID the prompt offers in one click, or ''
async function keepableName (account) {
  const old = account.dnameLegacyName
  if (!old || !needsDName(account)) return ''
  return !dnameProblem(old, account) && !await dnameTaken(old, account) ? old : ''
}

// taken means approved for someone, waiting on someone, or another Account ID
async function dnameTaken (name, account) {
  const lower = name.toLowerCase()
  const clash = await Account.exists({
    _id: { $ne: account._id },
    $or: [{ dnameLower: lower }, { dnamePendingLower: lower }, { username: lower }]
  })
  return Boolean(clash)
}

// the original game numbered guests by their account id
function guestName (account) {
  return `Guest${account._id}`
}

async function publicName (account) {
  if (account.dnameStatus === 'approved' && account.dname) return account.dname
  return guestName(account)
}

// play waits for a submission, not an approval
function needsDName (account) {
  return !account.dnameStatus || account.dnameStatus === 'none' || account.dnameStatus === 'rejected'
}

// what WhoAmI and the login responses tell the client
async function dnameFlags (account) {
  return {
    dname: await publicName(account),
    dname_submitted: account.dnameStatus === 'pending' || account.dnameStatus === 'approved',
    dname_approved: account.dnameStatus === 'approved'
  }
}

module.exports = { MAX_LENGTH, dnameProblem, keepsAccountId, keepableName, dnameTaken, guestName, publicName, needsDName, dnameFlags }
