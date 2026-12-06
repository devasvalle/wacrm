import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { findExistingContact } from '@/lib/contacts/dedupe'

/**
 * GET /api/internal/contacts/find?phone= — procura um contato da conta
 * por número (o formulário de contato checa duplicata no blur).
 */
export async function GET(request: Request) {
  const phone = new URL(request.url).searchParams.get('phone') ?? ''

  let accountId: string
  try {
    const ctx = await getCurrentAccount()
    accountId = ctx.accountId
  } catch (err) {
    return toErrorResponse(err)
  }

  if (!phone.trim()) return NextResponse.json({ contact: null })
  const contact = await findExistingContact(db, accountId, phone.trim())
  return NextResponse.json({ contact })
}
