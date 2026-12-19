import type { PhpValue } from './php'
import type {
  BlockNode,
  ElementorElement,
  FormRefs,
  WxrPost,
} from './types'
import { stripTags } from './html'
import { slugify } from './pages'
import { unserialize } from './php'
import { localUrl, numberOf, text } from './values'

export type FormKind = 'Contact Form 7' | 'Elementor form'

export interface PlannedForm {
  handle: string
  title: string
  kind: FormKind
  source: string
  wordpress: { id?: number; source: string }
  nodes: BlockNode[]
  fields: number
  recipients?: string
  recipientsNote?: string
  subject?: string
  successMessage?: string
  redirect?: string
  notes: string[]
  cf7?: { id: number; hash: string; title: string }
}

export interface ElementorScope {
  scope: string
  title: string
  elements: ElementorElement[]
}

export interface FormSite {
  title: string
  baseUrl: string
}

interface Converted {
  nodes: BlockNode[]
  notes: string[]
}

const EMAIL = /^[^\s@<>,;"[\]]+@[^\s@<>,;"[\]]+$/

const SHORTCODE = /^\s*\[contact-form-7\b([^\]]*)\]\s*$/i

const EMBED_PARAGRAPH =
  /<p\b[^>]*>\s*(\[contact-form-7\b[^\]]*\])\s*(?:<br\s*\/?>\s*)?<\/p>/gi

const EMBED_LINE = /^[ \t]*(\[contact-form-7\b[^\]]*\])[ \t]*$/gim

const BLOCK_TAGS = /<(?:p|div|h[1-6]|ul|ol|table)\b/i

const PARAGRAPH_BREAK =
  /<\/?(?:p|div|li|h[1-6]|fieldset|legend|ul|ol|table|tr|td|th)\b[^>]*>|\n[ \t]*\n/gi

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '\u2026',
  ndash: '\u2013',
  mdash: '\u2014',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201D',
  ldquo: '\u201C',
}

function decode(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, entity: string) => {
      if (entity.startsWith('#')) {
        const code =
          entity[1]?.toLowerCase() === 'x'
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10)

        try {
          return String.fromCodePoint(code)
        } catch {
          return match
        }
      }

      return ENTITIES[entity.toLowerCase()] ?? match
    }
  )
}

function plain(html: string): string {
  return decode(stripTags(html))
}

function node(name: string, props: BlockNode['props']): BlockNode {
  return { name, props }
}

/** A field name for Pluto: `your-name` becomes `your_name`. */
export function plutoName(raw: string): string {
  const name = raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const start = /^[a-z]/.test(name) ? name : `f_${name}`

  return (name ? start : 'field').slice(0, 40).replace(/_+$/, '') || 'field'
}

function uniqueName(name: string, used: Set<string>): string {
  let candidate = name
  let counter = 2

  while (used.has(candidate)) {
    candidate = `${name.slice(0, 36)}_${counter++}`
  }

  used.add(candidate)

  return candidate
}

/** A label from a name: `your-name` becomes "Your name". */
function readable(name: string): string {
  const words = name
    .replace(/[-_]?\d+$/, '')
    .replace(/[-_]+/g, ' ')
    .trim()

  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : 'Field'
}

function tidyLabel(value: string): string {
  return value
    .replace(/\(\s*(?:required|optional)\s*\)/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\*+\s*$/, '')
    .replace(/\s*:\s*$/, '')
    .trim()
}

function optionText(value: string): string {
  return decode(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/;/g, ',')
    .replace(/\|/g, '/')
    .trim()
}

function optionsProp(
  entries: { value: string; label: string }[]
): string | undefined {
  const parts = entries
    .map(({ value, label }) => {
      const cleanLabel = optionText(label)
      const cleanValue = optionText(value)

      if (!cleanLabel) {
        return ''
      }

      return cleanValue && cleanValue !== cleanLabel
        ? `${cleanValue}|${cleanLabel}`
        : cleanLabel
    })
    .filter(Boolean)

  return parts.length > 0 ? parts.join('; ') : undefined
}

function isOn(value: unknown): boolean {
  return (
    value === true ||
    value === 1 ||
    ['true', 'yes', 'on', '1'].includes(String(value).toLowerCase())
  )
}

function linkFrom(html: string, baseUrl: string): string | undefined {
  const href = /<a\b[^>]*?\shref=["']([^"']+)["']/i.exec(html)?.[1]

  if (!href || href.startsWith('#') || /^javascript:/i.test(href)) {
    return undefined
  }

  const url = decode(href)

  return /^(?:https?:|mailto:|tel:|\/)/i.test(url)
    ? localUrl(url, baseUrl)
    : undefined
}

interface Recipients {
  list: string[]
  dropped: string[]
}

function recipientsOf(value: string): Recipients {
  const list: string[] = []
  const dropped: string[] = []

  for (const part of value.split(/[,;\n]/)) {
    const entry = part.trim()

    if (!entry) {
      continue
    }

    if (EMAIL.test(entry) && entry.split("@")[1]!.includes(".")) {
      if (!list.includes(entry)) {
        list.push(entry)
      }
    } else {
      dropped.push(entry)
    }
  }

  return { list, dropped }
}

function recipientsText(
  source: string,
  where: string
): Pick<PlannedForm, 'recipients' | 'recipientsNote'> {
  const { list, dropped } = recipientsOf(source)

  if (dropped.length === 0 && list.length > 0) {
    return { recipients: list.join(', ') }
  }

  const left =
    dropped.length > 0
      ? `${where} has ${dropped.map((entry) => `\`${entry}\``).join(', ')}, which is not a plain address.`
      : `${where} is empty.`

  return {
    recipients: list.length > 0 ? list.join(', ') : undefined,
    recipientsNote: `${left} Open the form in the admin and set "Send the email to".`,
  }
}

function phpRecord(value: string | undefined): Record<string, PhpValue> {
  if (!value) {
    return {}
  }

  try {
    const parsed = unserialize(value)

    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? parsed
      : {}
  } catch {
    return {}
  }
}

function subjectOf(
  source: string,
  site: FormSite,
  notes: string[],
  where: string
): string | undefined {
  let changed = false
  const filled = source
    .replace(/\[(_site_title|site_name)\]/gi, () => site.title)
    .replace(/\[[^\]]*\]/g, () => {
      changed = true

      return ''
    })
    .replace(/(["'\u201C\u201D])\s*\1/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-:|]+|[\s\-:|]+$/g, '')
    .trim()

  if (changed) {
    notes.push(
      `${where} had mail-tags. They were removed from the subject: "${filled}".`
    )
  }

  return filled || undefined
}

export interface Tag {
  raw: string
  start: number
  end: number
  type: string
  closing: boolean
  required: boolean
  name?: string
  options: string[]
  values: string[]
}

const NAMED = new Set([
  'text',
  'email',
  'url',
  'tel',
  'number',
  'range',
  'date',
  'textarea',
  'select',
  'radio',
  'checkbox',
  'acceptance',
  'hidden',
  'file',
  'quiz',
  'captchac',
  'captchar',
  'recaptcha',
  'turnstile',
  'honeypot',
  'count',
])

function findClose(source: string, open: number): number {
  let quote = ''

  for (let index = open + 1; index < source.length; index++) {
    const char = source[index]!

    if (quote) {
      if (char === quote) {
        quote = ''
      }
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === ']') {
      return index
    } else if (char === '[') {
      return -1
    }
  }

  return -1
}

function parseTag(source: string, open: number, close: number): Tag | undefined {
  const inner = source.slice(open + 1, close)
  const raw = source.slice(open, close + 1)
  const closing = /^\/([a-z][\w-]*)\s*$/i.exec(inner)

  if (closing) {
    return {
      raw,
      start: open,
      end: close + 1,
      type: closing[1]!.toLowerCase(),
      closing: true,
      required: false,
      options: [],
      values: [],
    }
  }

  const match = /^([a-z][\w-]*)(\*?)(?:\s([\s\S]*))?$/i.exec(inner)

  if (!match) {
    return undefined
  }

  const type = match[1]!.toLowerCase()
  const words: string[] = []
  const values: string[] = []

  for (const token of (match[3] ?? '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    if (token[3] !== undefined) {
      words.push(token[3])
    } else {
      values.push(token[1] ?? token[2] ?? '')
    }
  }

  const name = NAMED.has(type) ? words.shift() : undefined

  return {
    raw,
    start: open,
    end: close + 1,
    type,
    closing: false,
    required: match[2] === '*',
    name,
    options: words,
    values,
  }
}

/** The tags of a Contact Form 7 template, in order. A closing tag (`[/acceptance]`) is a tag too. */
export function scanTags(template: string): Tag[] {
  const tags: Tag[] = []
  let index = 0

  while (index < template.length) {
    const open = template.indexOf('[', index)

    if (open < 0) {
      break
    }

    const close = findClose(template, open)
    const tag = close < 0 ? undefined : parseTag(template, open, close)

    if (tag) {
      tags.push(tag)
      index = tag.end
    } else {
      index = open + 1
    }
  }

  return tags
}

function cleanLabel(html: string): string {
  return tidyLabel(plain(html.replace(/\[[^\]]*\]/g, ' ')))
}

function enclosingLabel(template: string, tag: Tag): string | undefined {
  const lower = template.toLowerCase()
  const open = lower.lastIndexOf('<label', tag.start)
  const closed = lower.lastIndexOf('</label', tag.start)

  if (open < 0 || closed > open) {
    return undefined
  }

  const close = lower.indexOf('</label', tag.end)
  const from = template.indexOf('>', open) + 1

  if (close < 0 || from <= 0 || from > tag.start) {
    return undefined
  }

  return cleanLabel(template.slice(from, close)) || undefined
}

function lastBreak(slice: string): number {
  let end = 0

  for (const match of slice.matchAll(PARAGRAPH_BREAK)) {
    end = match.index + match[0].length
  }

  return end
}

function textBefore(template: string, tags: Tag[], index: number): string {
  const tag = tags[index]!
  const from = index > 0 ? tags[index - 1]!.end : 0
  const slice = template.slice(from, tag.start)

  return cleanLabel(slice.slice(lastBreak(slice)))
}

function rawAfter(template: string, tags: Tag[], index: number): string {
  const tag = tags[index]!
  const to = tags[index + 1]?.start ?? template.length
  const slice = template.slice(tag.end, to)
  const next = slice.search(new RegExp(PARAGRAPH_BREAK.source, 'i'))

  return next >= 0 ? slice.slice(0, next) : slice
}

function textAfter(template: string, tags: Tag[], index: number): string {
  return cleanLabel(rawAfter(template, tags, index))
}

interface Label {
  text: string
  help?: string
}

function labelOf(
  template: string,
  tags: Tag[],
  index: number,
  after: boolean
): Label {
  const tag = tags[index]!
  const found =
    enclosingLabel(template, tag) ||
    textBefore(template, tags, index) ||
    (after ? textAfter(template, tags, index) : '')

  if (found.length > 100) {
    return { text: '', help: found.length <= 300 ? found : undefined }
  }

  return { text: found }
}

function limit(tag: Tag, key: string): number | undefined {
  const entry = tag.options.find((option) =>
    option.toLowerCase().startsWith(`${key}:`)
  )

  return entry ? numberOf(entry.slice(key.length + 1)) : undefined
}

function hasOption(tag: Tag, key: string): boolean {
  return tag.options.some((option) => option.toLowerCase() === key)
}

function rowsOf(tag: Tag): number | undefined {
  for (const option of tag.options) {
    const match = /^(\d*)x(\d+)$/i.exec(option) ?? /^rows:(\d+)$/i.exec(option)

    if (match) {
      return Number(match[match.length - 1])
    }
  }

  return undefined
}

function placeholderOf(tag: Tag): string | undefined {
  return hasOption(tag, 'placeholder') || hasOption(tag, 'watermark')
    ? tag.values[0] && optionText(tag.values[0])
    : undefined
}

function pairs(tag: Tag): { value: string; label: string }[] {
  return tag.values.map((entry) => {
    const [label = '', ...rest] = entry.split('|')

    return { label, value: rest.length > 0 ? rest.join('|') : label }
  })
}

const SPAM_TAGS = new Set(['quiz', 'captchac', 'captchar', 'recaptcha', 'turnstile', 'honeypot'])

const TEXT_INPUTS: Record<string, string> = {
  text: 'text',
  email: 'email',
  url: 'url',
  tel: 'tel',
  number: 'number',
  range: 'number',
  date: 'date',
}

function convertTemplate(
  template: string,
  site: FormSite
): Converted {
  const tags = scanTags(template)
  const used = new Set<string>()
  const nodes: BlockNode[] = []
  const notes: string[] = []

  for (let index = 0; index < tags.length; index++) {
    const tag = tags[index]!

    if (tag.closing || tag.type === 'response') {
      continue
    }

    const name = tag.name ?? ''
    const shown = name || tag.type

    if (SPAM_TAGS.has(tag.type)) {
      notes.push(
        `Dropped the \`${tag.type}\` tag${name ? ` "${name}"` : ''}: the spam protection of Pluto forms is built in.`
      )

      continue
    }

    if (tag.type === 'file') {
      notes.push(
        `Dropped the file field "${shown}": Pluto forms have no file upload.`
      )

      continue
    }

    if (tag.type === 'count') {
      notes.push(`Dropped the character count "${shown}": it only shows a number.`)

      continue
    }

    if (tag.type === 'submit') {
      nodes.push(node('form-submit', { label: tag.values[0] ? optionText(tag.values[0]) : undefined }))

      continue
    }

    if (tag.type === 'hidden') {
      nodes.push(
        node('form-hidden', {
          name: uniqueName(plutoName(name), used),
          value: tag.values[0] ? optionText(tag.values[0]) : undefined,
        })
      )

      continue
    }

    const textInput = TEXT_INPUTS[tag.type]
    const fieldName = () => uniqueName(plutoName(name), used)

    if (textInput || tag.type === 'textarea') {
      const label = labelOf(template, tags, index, false)
      const isArea = tag.type === 'textarea'
      const placeholder = placeholderOf(tag)

      if (tag.values.length > 0 && !placeholder && tag.values[0]) {
        notes.push(`The default value of "${shown}" was not kept.`)
      }

      if (tag.type === 'range') {
        notes.push(`The range "${shown}" became a number field with no slider.`)
      }

      if (
        tag.type === 'date' &&
        tag.options.some((option) => /^m(?:in|ax):/i.test(option))
      ) {
        notes.push(`The date limits of "${shown}" were not kept.`)
      }

      nodes.push(
        node(isArea ? 'form-textarea' : 'form-input', {
          label: label.text || readable(name),
          name: fieldName(),
          type: isArea || textInput === 'text' ? undefined : textInput,
          placeholder,
          help: label.help,
          required: tag.required ? true : undefined,
          rows: isArea ? rowsOf(tag) : undefined,
          minLength: limit(tag, 'minlength'),
          maxLength: limit(tag, 'maxlength'),
          min: tag.type === 'number' || tag.type === 'range' ? limit(tag, 'min') : undefined,
          max: tag.type === 'number' || tag.type === 'range' ? limit(tag, 'max') : undefined,
        })
      )

      continue
    }

    if (tag.type === 'select') {
      const label = labelOf(template, tags, index, false)
      const entries = pairs(tag)
      let placeholder: string | undefined

      if (hasOption(tag, 'first_as_label') && entries.length > 0) {
        placeholder = optionText(entries.shift()!.label)
      }

      if (hasOption(tag, 'multiple')) {
        notes.push(
          `The select "${shown}" allows many choices. The Pluto select takes one.`
        )
      }

      nodes.push(
        node('form-select', {
          label: label.text || readable(name),
          name: fieldName(),
          options: optionsProp(entries),
          placeholder,
          help: label.help,
          required: tag.required ? true : undefined,
        })
      )

      continue
    }

    if (tag.type === 'radio') {
      const label = labelOf(template, tags, index, false)

      nodes.push(
        node('form-radio', {
          label: label.text || readable(name),
          name: fieldName(),
          options: optionsProp(pairs(tag)),
          help: label.help,
          required: tag.required ? true : undefined,
        })
      )

      continue
    }

    if (tag.type === 'checkbox') {
      const entries = pairs(tag)
      const label = labelOf(template, tags, index, false)

      if (entries.length > 1) {
        const base = plutoName(name)
        const names = entries.map((_, position) =>
          uniqueName(`${base.slice(0, 36)}_${position + 1}`, used)
        )

        notes.push(
          `The checkbox group "${shown}" became ${entries.length} checkboxes (${names.join(', ')}), because Pluto has no multi-choice field.`
        )

        entries.forEach((entry, position) => {
          nodes.push(
            node('form-checkbox', {
              label: label.text
                ? `${label.text}: ${optionText(entry.label)}`
                : optionText(entry.label),
              name: names[position],
              required: tag.required ? true : undefined,
            })
          )
        })

        continue
      }

      const only = entries[0] ? optionText(entries[0].label) : ''

      nodes.push(
        node('form-checkbox', {
          label: label.text || only || readable(name),
          name: fieldName(),
          help: label.help,
          required: tag.required ? true : undefined,
        })
      )

      continue
    }

    if (tag.type === 'acceptance') {
      const next = tags
        .slice(index + 1)
        .find((entry) => entry.type === 'acceptance')
      const closing = next?.closing ? next : undefined
      const inner = closing ? template.slice(tag.end, closing.start) : ''
      const label = inner.trim()
        ? { text: tidyLabel(plain(inner)) }
        : labelOf(template, tags, index, true)
      const linkSource =
        inner ||
        enclosingHtml(template, tag) ||
        rawAfter(template, tags, index)

      nodes.push(
        node('form-consent', {
          label: label.text || readable(name),
          name: fieldName(),
          link: linkFrom(linkSource, site.baseUrl),
          help: label.help,
          required: hasOption(tag, 'optional') ? false : undefined,
        })
      )

      continue
    }

    notes.push(
      `Dropped the tag \`${tag.raw.length > 60 ? `${tag.raw.slice(0, 57)}...` : tag.raw}\`: Pluto has no field for it (an add-on tag).`
    )
  }

  return { nodes, notes }
}

function enclosingHtml(template: string, tag: Tag): string | undefined {
  const lower = template.toLowerCase()
  const open = lower.lastIndexOf('<label', tag.start)
  const closed = lower.lastIndexOf('</label', tag.start)
  const close = lower.indexOf('</label', tag.end)

  return open >= 0 && closed <= open && close >= 0
    ? template.slice(open, close)
    : undefined
}

function fieldCount(nodes: BlockNode[]): number {
  return nodes.filter((entry) => entry.name !== 'form-submit').length
}

/**
 * Turns the template of a Contact Form 7 form (the `_form` meta) into `form-*` blocks.
 * @see https://contactform7.com/tag-syntax/
 */
export function convertCf7(
  post: WxrPost,
  site: FormSite
): Omit<PlannedForm, 'handle'> {
  const { nodes, notes } = convertTemplate(post.meta._form ?? '', site)
  const mail = phpRecord(post.meta._mail)
  const messages = phpRecord(post.meta._messages)
  const where = 'The mail recipient'
  const recipient = typeof mail.recipient === 'string' ? mail.recipient : ''
  const recipients = recipientsText(recipient, where)
  const subject =
    typeof mail.subject === 'string'
      ? subjectOf(mail.subject, site, notes, 'The mail subject')
      : undefined
  const sent = messages.mail_sent_ok
  const second = phpRecord(post.meta._mail_2)

  if (Object.keys(mail).length > 0) {
    notes.push(
      'The mail body was not kept: Pluto sends every field in the email.'
    )
  }

  if (second.active === true || second.active === 1) {
    notes.push(
      'The second mail (the auto-reply to the visitor) was not imported.'
    )
  }

  const title = post.title || `Form ${post.id}`

  return {
    title,
    kind: 'Contact Form 7',
    source: `Contact Form 7, post ${post.id}`,
    wordpress: { id: post.id, source: 'contact-form-7' },
    nodes,
    fields: fieldCount(nodes),
    ...recipients,
    subject,
    successMessage:
      typeof sent === 'string' && sent.trim() ? sent.trim() : undefined,
    notes,
    cf7: { id: post.id, hash: post.meta._hash ?? '', title },
  }
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === 'object' && entry !== null
      )
    : []
}

function optionLines(value: unknown): { value: string; label: string }[] {
  return (text(value) ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [label = '', ...rest] = line.split('|')

      return { label, value: rest.length > 0 ? rest.join('|') : label }
    })
}

const ELEMENTOR_INPUTS: Record<string, string> = {
  text: 'text',
  email: 'email',
  url: 'url',
  tel: 'tel',
  number: 'number',
  date: 'date',
  time: 'text',
}

const ELEMENTOR_DROPPED: Record<string, string> = {
  file: 'Pluto forms have no file upload',
  upload: 'Pluto forms have no file upload',
  password: 'a form should not collect a password',
  html: 'it is a block of HTML, not a field',
  recaptcha: 'the spam protection of Pluto forms is built in',
  recaptcha_v3: 'the spam protection of Pluto forms is built in',
  honeypot: 'the spam protection of Pluto forms is built in',
  step: 'Pluto forms have no steps, so the fields stay in one form',
}

const KEPT_ACTIONS = new Set(['email', 'email2', 'redirect'])

function elementorField(
  item: Record<string, unknown>,
  index: number,
  used: Set<string>,
  notes: string[],
  site: FormSite
): BlockNode[] {
  const type = (text(item.field_type) ?? 'text').toLowerCase()
  const rawName = text(item.custom_id) ?? text(item._id) ?? `field_${index + 1}`
  const placeholder = text(item.placeholder)
  const label =
    plain(text(item.field_label) ?? '') ||
    placeholder ||
    (/^field_[a-z0-9]{3,}$/i.test(rawName) ? '' : readable(rawName)) ||
    'Field'
  const required = isOn(item.required) ? true : undefined
  const widthValue = text(item.width)
  const width = widthValue === '50' ? 'half' : undefined

  if (widthValue && widthValue !== '100' && widthValue !== '50') {
    notes.push(
      `The width ${widthValue}% of "${label}" became the full width: Pluto has full and half.`
    )
  }

  if (ELEMENTOR_DROPPED[type]) {
    notes.push(`Dropped the ${type} field "${label}": ${ELEMENTOR_DROPPED[type]}.`)

    return []
  }

  const name = () => uniqueName(plutoName(rawName), used)

  if (type in ELEMENTOR_INPUTS) {
    const kind = ELEMENTOR_INPUTS[type]!

    if (type === 'time') {
      notes.push(`The time field "${label}" became a text field.`)
    }

    return [
      node('form-input', {
        label,
        name: name(),
        type: kind === 'text' ? undefined : kind,
        placeholder,
        required,
        width,
        min: type === 'number' ? numberOf(item.field_min) : undefined,
        max: type === 'number' ? numberOf(item.field_max) : undefined,
      }),
    ]
  }

  if (type === 'textarea') {
    return [
      node('form-textarea', {
        label,
        name: name(),
        placeholder,
        required,
        width,
        rows: numberOf(item.rows),
      }),
    ]
  }

  if (type === 'select' || type === 'radio') {
    if (type === 'select' && isOn(item.allow_multiple)) {
      notes.push(
        `The select "${label}" allows many choices. The Pluto select takes one.`
      )
    }

    return [
      node(type === 'select' ? 'form-select' : 'form-radio', {
        label,
        name: name(),
        options: optionsProp(optionLines(item.field_options)),
        placeholder: type === 'select' ? placeholder : undefined,
        required,
        width,
      }),
    ]
  }

  if (type === 'checkbox') {
    const entries = optionLines(item.field_options)

    if (entries.length > 1) {
      const base = plutoName(rawName)
      const names = entries.map((_, position) =>
        uniqueName(`${base.slice(0, 36)}_${position + 1}`, used)
      )

      notes.push(
        `The checkbox group "${label}" became ${entries.length} checkboxes (${names.join(', ')}), because Pluto has no multi-choice field.`
      )

      return entries.map((entry, position) =>
        node('form-checkbox', {
          label: `${label}: ${optionText(entry.label)}`,
          name: names[position],
          required,
          width,
        })
      )
    }

    return [
      node('form-checkbox', {
        label: text(item.field_label)
          ? label
          : (entries[0] ? optionText(entries[0].label) : label),
        name: name(),
        required,
        width,
      }),
    ]
  }

  if (type === 'acceptance') {
    const html = text(item.acceptance_text) ?? ''

    return [
      node('form-consent', {
        label: plain(html) || label,
        name: name(),
        link: linkFrom(html, site.baseUrl),
        required: required ? undefined : false,
        width,
      }),
    ]
  }

  if (type === 'hidden') {
    return [
      node('form-hidden', {
        name: name(),
        value: text(item.field_value),
      }),
    ]
  }

  notes.push(`Dropped the "${type}" field "${label}": Pluto has no field for it.`)

  return []
}

/**
 * Turns the settings of an Elementor Pro `form` widget into `form-*` blocks and the form settings.
 * The setting names are the ones of the Elementor Pro form widget (`form_fields`, `field_type`,
 * `custom_id`, `field_label`, `field_options`, `acceptance_text`, `button_text`, `email_to`,
 * `email_subject`, `success_message`, `redirect_to`, `submit_actions`).
 * @see https://elementor.com/help/form-widget/
 */
export function convertElementorForm(
  settings: Record<string, unknown>,
  site: FormSite
): Pick<
  PlannedForm,
  | 'nodes'
  | 'fields'
  | 'recipients'
  | 'recipientsNote'
  | 'subject'
  | 'successMessage'
  | 'redirect'
  | 'notes'
> {
  const used = new Set<string>()
  const notes: string[] = []
  const nodes = listOf(settings.form_fields).flatMap((item, index) =>
    elementorField(item, index, used, notes, site)
  )
  const actions = Array.isArray(settings.submit_actions)
    ? settings.submit_actions.map(String)
    : undefined
  const others = (actions ?? []).filter((action) => !KEPT_ACTIONS.has(action))

  if (others.length > 0) {
    notes.push(
      `The submit actions ${others.map((action) => `"${action}"`).join(', ')} were not imported.`
    )
  }

  const emails = !actions || actions.includes('email')
  const to = text(settings.email_to)
  const recipients = emails
    ? recipientsText(to ?? '', 'The email recipient')
    : {
        recipientsNote:
          'The form has no email action. Open the form in the admin and set "Send the email to".',
      }
  const subject =
    emails && text(settings.email_subject)
      ? subjectOf(text(settings.email_subject)!, site, notes, 'The email subject')
      : undefined
  const target = settings.redirect_to
  const redirectUrl =
    typeof target === 'object' && target !== null
      ? text((target as { url?: unknown }).url)
      : text(target)
  const redirect =
    redirectUrl && (!actions || actions.includes('redirect'))
      ? localUrl(redirectUrl, site.baseUrl)
      : undefined

  nodes.push(node('form-submit', { label: text(settings.button_text) }))

  return {
    nodes,
    fields: fieldCount(nodes),
    ...recipients,
    subject,
    successMessage: text(settings.success_message),
    redirect,
    notes,
  }
}

function handleOf(value: string, fallback: string): string {
  return (
    slugify(value).slice(0, 60).replace(/-+$/, '') || fallback
  )
}

function decodeSlug(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export interface FormScan {
  posts: WxrPost[]
  scopes: ElementorScope[]
  site: FormSite
}

function walkForms(
  elements: ElementorElement[] | undefined,
  visit: (element: ElementorElement) => void
) {
  for (const element of elements ?? []) {
    if (text(element.settings?.hide_desktop)) {
      continue
    }

    if (element.elType === 'widget' && element.widgetType === 'form') {
      visit(element)
    }

    walkForms(element.elements, visit)
  }
}

const SKIPPED = new Set(['trash', 'auto-draft'])

/**
 * Finds every form of the export, converts it and gives it a handle. A Contact Form 7 form is a
 * `wpcf7_contact_form` post. An Elementor form is a `form` widget of a page or of the footer. The
 * handle is the slug of the post, or the slug of the title, and a clash gets `-2`.
 */
export function planForms(scan: FormScan): PlannedForm[] {
  const taken = new Set<string>()
  const forms: PlannedForm[] = []

  const claim = (base: string): string => {
    let handle = base
    let index = 2

    while (taken.has(handle)) {
      handle = `${base.slice(0, 56)}-${index++}`
    }

    taken.add(handle)

    return handle
  }

  for (const post of scan.posts) {
    if (SKIPPED.has(post.status)) {
      continue
    }

    const converted = convertCf7(post, scan.site)

    forms.push({
      ...converted,
      handle: claim(
        handleOf(decodeSlug(post.slug), '') ||
          handleOf(post.title, `form-${post.id}`)
      ),
    })
  }

  for (const scope of scan.scopes) {
    walkForms(scope.elements, (element) => {
      const id = element.id ?? ''

      if (!id) {
        return
      }

      const settings = element.settings ?? {}
      const name = text(settings.form_name)
      const title =
        name && name.toLowerCase() !== 'new form'
          ? name
          : `Form (${scope.title})`
      const converted = convertElementorForm(settings, scan.site)

      forms.push({
        ...converted,
        title,
        kind: 'Elementor form',
        source: `Elementor form on "${scope.title}"`,
        wordpress: { source: `elementor:${scope.scope}:${id}` },
        handle: claim(handleOf(title, 'form')),
      })
    })
  }

  return forms
}

interface ShortcodeAttributes {
  id?: string
  title?: string
}

function shortcodeAttributes(source: string): ShortcodeAttributes {
  const found: Record<string, string> = {}

  for (const match of source.matchAll(
    /([a-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi
  )) {
    found[match[1]!.toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? ''
  }

  return { id: found.id, title: found.title }
}

function matchCf7(
  forms: PlannedForm[],
  attributes: ShortcodeAttributes
): string | undefined {
  const { id, title } = attributes

  if (id) {
    const byId = forms.find((form) => String(form.cf7!.id) === id)

    if (byId) {
      return byId.handle
    }

    if (id.length >= 4) {
      const byHash = forms.find((form) => form.cf7!.hash.startsWith(id))

      if (byHash) {
        return byHash.handle
      }
    }
  }

  if (title) {
    return forms.find(
      (form) => form.cf7!.title.toLowerCase() === title.toLowerCase()
    )?.handle
  }

  return undefined
}

/**
 * How a page finds the form of an embed. `scope` is the id of the page (or its path), so an
 * Elementor form widget gets the source `elementor:<scope>:<element id>`.
 */
export function formRefs(forms: PlannedForm[], scope: string): FormRefs {
  const cf7 = forms.filter((form) => form.cf7)

  return {
    shortcode(code) {
      const match = SHORTCODE.exec(code)

      return match
        ? matchCf7(cf7, shortcodeAttributes(match[1] ?? ''))
        : undefined
    },
    elementor(elementId) {
      return forms.find(
        (form) => form.wordpress.source === `elementor:${scope}:${elementId}`
      )?.handle
    },
  }
}

/** The `pluto-form` block that shows a form of the site. */
export function formEmbed(handle: string): BlockNode {
  return { name: 'pluto-form', props: { form: handle } }
}

/**
 * Splits the HTML of a text at each paragraph that is only a `[contact-form-7]` shortcode of a
 * form that was imported. A piece is HTML, or the handle of the form. Another shortcode stays in
 * the text.
 */
export function splitEmbeds(
  html: string,
  refs: FormRefs
): (string | { handle: string })[] {
  const pattern = BLOCK_TAGS.test(html) ? EMBED_PARAGRAPH : EMBED_LINE
  const pieces: (string | { handle: string })[] = []
  let last = 0

  for (const match of html.matchAll(pattern)) {
    const handle = refs.shortcode(match[1] ?? '')

    if (!handle) {
      continue
    }

    pieces.push(html.slice(last, match.index), { handle })
    last = match.index + match[0].length
  }

  pieces.push(html.slice(last))

  return pieces
}
