import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { db } from '@/lib/db/query-builder'
import { normalizeKey, isUniqueViolation } from '@/lib/contacts/dedupe'
import {
  resolveImportTagIds,
  assignImportedContactTags,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags'

interface ImportRow {
  phone: string
  name?: string | null
  email?: string | null
  company?: string | null
  tagNames: string[]
}

/**
 * POST /api/internal/contacts/import — importa contatos em lote a
 * partir das linhas já lidas do CSV no navegador (o modal de
 * importação faz o parse e o de-dupe dentro do arquivo; aqui ficam
 * o de-dupe contra a conta, a resolução de tags e os inserts).
 */
export async function POST(request: Request) {
  let ctx: Awaited<ReturnType<typeof getCurrentAccount>>
  try {
    ctx = await getCurrentAccount()
  } catch (err) {
    return toErrorResponse(err)
  }

  const body = (await request.json().catch(() => null)) as {
    rows?: ImportRow[]
    canCreateTags?: boolean
  } | null
  if (!body || !Array.isArray(body.rows)) {
    return NextResponse.json({ error: 'Dados inválidos.' }, { status: 400 })
  }

  let imported = 0
  let skipped = 0
  let failed = 0
  const failedDetails: { phone: string; name?: string; reason: string }[] = []

  // 1) Pula os números que já existem nesta conta. Uma leitura da
  // coluna gerada `phone_normalized` → Set.
  const { data: existingRows } = await db
    .from('contacts')
    .select('phone_normalized')
    .eq('account_id', ctx.accountId)
  const existing = new Set(
    (existingRows ?? [])
      .map((r) => r.phone_normalized as string | null)
      .filter((p): p is string => !!p),
  )

  const toInsert = body.rows.filter((row) => {
    if (existing.has(normalizeKey(row.phone))) {
      skipped++
      return false
    }
    return true
  })

  // 2) Resolve os nomes das tags → ids (admin+ pode criar as que faltam).
  const allTagNames = toInsert.flatMap((row) => row.tagNames)
  let tagIdByKey = new Map<string, string>()
  const skippedNames: string[] = []
  if (allTagNames.length > 0) {
    const resolved = await resolveImportTagIds(db, {
      accountId: ctx.accountId,
      userId: ctx.userId,
      tagNames: allTagNames,
      canCreateTags: body.canCreateTags ?? false,
    })
    tagIdByKey = resolved.tagIdByKey
    skippedNames.push(...resolved.skippedNames)
  }

  const tagAssignments: ContactTagAssignment[] = []

  // 3) Insere em lotes de 50. O índice único é o backstop: um 23505
  // (corrida, ou um formato que normaliza igual) conta como pulado,
  // não como falha.
  const chunkSize = 50
  for (let i = 0; i < toInsert.length; i += chunkSize) {
    const chunk = toInsert.slice(i, i + chunkSize)
    const rows = chunk.map((row) => ({
      user_id: ctx.userId,
      account_id: ctx.accountId,
      phone: row.phone,
      name: row.name || null,
      email: row.email || null,
      company: row.company || null,
    }))

    const { data, error } = await db.from('contacts').insert(rows).select('id')

    if (error) {
      // Tenta um por um para que uma linha ruim/duplicada não afunde o lote.
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j]
        const source = chunk[j]
        const { data: singleData, error: singleErr } = await db
          .from('contacts')
          .insert(row)
          .select('id')
          .single()

        if (!singleErr && singleData) {
          imported++
          if (source.tagNames.length > 0) {
            tagAssignments.push({
              contactId: singleData.id,
              tagNames: source.tagNames,
            })
          }
        } else if (isUniqueViolation(singleErr)) {
          skipped++
        } else {
          failed++
          console.error('[contacts import] insert failed for', row.phone, singleErr)
          failedDetails.push({
            phone: row.phone,
            name: row.name ?? undefined,
            reason: (singleErr as { message?: string } | null)?.message ?? 'Motivo desconhecido',
          })
        }
      }
    } else {
      const inserted = data ?? []
      imported += inserted.length
      // inserted[j] ↔ chunk[j] só vale porque um único INSERT preserva
      // a ordem do RETURNING.
      for (let j = 0; j < inserted.length; j++) {
        const source = chunk[j]
        if (!source || source.tagNames.length === 0) continue
        tagAssignments.push({
          contactId: inserted[j].id,
          tagNames: source.tagNames,
        })
      }
    }
  }

  // 4) Liga as tags aos contatos criados. Falha aqui não deve mascarar
  // um import de contatos bem-sucedido.
  let tagsAssigned = 0
  try {
    tagsAssigned = await assignImportedContactTags(db, tagAssignments, tagIdByKey)
  } catch {
    // O navegador mostra o aviso de tags; o resultado segue.
  }

  return NextResponse.json({
    imported,
    skipped,
    failed,
    failedDetails,
    tagsAssigned,
    skippedNames,
  })
}
