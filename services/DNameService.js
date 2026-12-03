const path = require('path')
const express = require('express')

const Account = require('../db/models/Account')
const { dnameProblem, dnameTaken, publicName, keepsAccountId } = require('../utils/dname')
const { makeLimiter, allowAll, hourMs } = require('../utils/rateLimit')

const REASON_MAX = 200
const submitsPerHour = makeLimiter(10, hourMs)

module.exports = function installDNameRoutes ({ app, requireStaff, createXML }) {
  async function sessionAccount (req) {
    const ses = req.session
    if (!ses || !ses.logged || !ses.userId) return null
    return Account.findById(ses.userId)
  }

  // returns null on success, or an error code
  async function submit (account, raw) {
    if (account.dnameStatus === 'pending' || account.dnameStatus === 'approved') return 'ALREADY_SUBMITTED'
    if (!allowAll([[submitsPerHour, account._id]])) return 'TOO_MANY'

    const name = String(raw || '').trim()
    const problem = dnameProblem(name, account)
    if (problem) return problem
    if (await dnameTaken(name, account)) return 'DNAME_TAKEN'

    // the status in the filter stops a double submit from racing past the check
    const result = await Account.updateOne(
      { _id: account._id, dnameStatus: { $in: ['none', 'rejected', null] } },
      {
        $set: {
          dnamePending: name,
          dnamePendingLower: name.toLowerCase(),
          dnameStatus: 'pending',
          dnameSubmittedAt: new Date(),
          dnameRejectReason: '',
          dnameKeptAccountId: keepsAccountId(name, account)
        }
      }
    )
    if (!result.modifiedCount) return 'ALREADY_SUBMITTED'

    console.log(`[dname] ${account.username} submitted "${name}"${keepsAccountId(name, account) ? ' (kept Account ID)' : ''}`)
    return null
  }

  // players

  app.post('/account/dname', express.json(), async (req, res) => {
    const account = await sessionAccount(req)
    if (!account) return res.status(401).json({ success: false, error: 'NOT_LOGGED_IN' })

    const error = await submit(account, req.body?.dname)
    if (error) return res.json({ success: false, error })
    res.json({ success: true, status: 'pending' })
  })

  // the original site's D-Name page (ph-dname.js) posts here and knows only these codes
  app.post('/fairies/api/SubmitDNameRequest', async (req, res) => {
    const account = await sessionAccount(req)
    let code = ''

    if (!account) code = 'USER_NOT_LOGGED_IN'
    else {
      const error = await submit(account, req.body?.dname)
      if (error === 'ALREADY_SUBMITTED') code = 'USER_FLOW_ERROR'
      else if (error === 'DNAME_TAKEN') code = 'DNAME_TAKEN'
      else if (error) code = 'BAD_DNAME'
    }

    res.setHeader('content-type', 'text/xml')
    res.send(createXML({
      SubmitDNameRequestResponse: code
        ? { success: false, error: { '@code': code } }
        : { success: true }
    }))
  })

  // staff

  function forStaff (account) {
    return {
      accountId: account._id,
      username: account.username,
      name: account.dnameStatus === 'approved' ? account.dname : account.dnamePending || account.dname,
      status: account.dnameStatus,
      submittedAt: account.dnameSubmittedAt,
      reviewedBy: account.dnameReviewedBy,
      reviewedAt: account.dnameReviewedAt,
      reason: account.dnameRejectReason,
      keptAccountId: Boolean(account.dnameKeptAccountId)
    }
  }

  app.get('/fairies/api/gm/dnames', async (req, res) => {
    const staff = await requireStaff(req, res)
    if (!staff) return

    const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending'
    const filter = { dnameStatus: status, deleted: { $ne: true } }

    const term = String(req.query.search || '').trim().toLowerCase()
    if (term) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      filter.$or = [{ username: { $regex: escaped } }, { dnameLower: { $regex: escaped } }, { dnamePendingLower: { $regex: escaped } }]
    }

    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20))
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    // pending is worked oldest first; the others show the latest decisions first
    const sort = status === 'pending' ? { dnameSubmittedAt: 1 } : { dnameReviewedAt: -1 }

    const [accounts, total, pending] = await Promise.all([
      Account.find(filter).sort(sort).skip((page - 1) * pageSize).limit(pageSize),
      Account.countDocuments(filter),
      Account.countDocuments({ dnameStatus: 'pending', deleted: { $ne: true } })
    ])

    res.send({ pending, total, page, pageSize, entries: accounts.map(forStaff) })
  })

  app.post('/fairies/api/gm/dnames/:accountId/review', express.json(), async (req, res) => {
    const staff = await requireStaff(req, res)
    if (!staff) return

    const decision = String(req.body?.status || '')
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).send({ message: 'Status must be approved or rejected.' })
    }

    const account = await Account.findById(Number(req.params.accountId)).catch(() => null)
    if (!account) return res.status(404).send({ message: 'No such account.' })

    const reviewed = { dnameReviewedBy: staff.username, dnameReviewedAt: new Date() }

    if (decision === 'approved') {
      if (account.dnameStatus !== 'pending') return res.status(409).send({ message: 'That D-Name is not waiting for review.' })

      try {
        await Account.updateOne({ _id: account._id }, {
          $set: {
            ...reviewed,
            dname: account.dnamePending,
            dnameLower: account.dnamePendingLower,
            dnameStatus: 'approved',
            dnamePending: '',
            dnamePendingLower: '',
            dnameRejectReason: '',
            // settled, so the old Account ID stops being held for them
            dnameLegacyName: ''
          }
        })
      } catch (err) {
        // the unique index on dnameLower
        if (err.code === 11000) return res.status(409).send({ message: 'Another account already has that D-Name. Reject this one.' })
        throw err
      }
    } else {
      // rejecting an approved name takes it back, e.g. one that slipped through
      if (!['pending', 'approved'].includes(account.dnameStatus)) return res.status(409).send({ message: 'There is no D-Name to reject.' })

      await Account.updateOne({ _id: account._id }, {
        $set: {
          ...reviewed,
          dname: '',
          dnameStatus: 'rejected',
          dnamePending: '',
          dnamePendingLower: '',
          dnameRejectReason: String(req.body?.reason || '').trim().slice(0, REASON_MAX),
          // a rejected Account ID is not offered again
          ...(account.dnameKeptAccountId ? { dnameLegacyName: '' } : {})
        },
        $unset: { dnameLower: '' }
      })
    }

    console.log(`[dname] ${staff.username} ${decision} "${forStaff(account).name}" for ${account.username}`)
    const fresh = await Account.findById(account._id)
    res.send({ ...forStaff(fresh), publicName: await publicName(fresh) })
  })

  app.get('/gm/dnames', (req, res) => {
    res.sendFile(path.join(__dirname, '../public/gmDNames.html'))
  })
}
