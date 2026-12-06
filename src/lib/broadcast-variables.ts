import type { Contact } from '@/types';

/**
 * Mapeamento de variáveis de template — cada placeholder (chave
 * geralmente "1", "2", …) é resolvido no envio. `field` mapeia para
 * um campo embutido do contato (nome/telefone/e-mail/empresa);
 * `custom_field` lê de `contact_custom_values` pela chave do campo.
 *
 * Módulo puro (sem React): usado pelo hook do wizard no navegador e
 * pela rota `/api/broadcasts/prepare` no servidor.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

/** contactId → (customFieldId → value). */
export type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Resolução por contato dos placeholders. Mapeamentos estáticos e de
 * campo embutido resolvem de forma síncrona; campos personalizados
 * leem de um índice pré-montado para evitar N+1 durante o envio.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      return fieldMap[v.value] ?? '';
    }

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}
