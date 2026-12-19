import type {
  PlutoBlock,
  PlutoComponentBlock,
} from '../../../core/shared/utils/blocks/types'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parsePlutoBlocks } from '../../../core/server/utils/pluto-blocks'
import { parseBlocks } from '../../../core/shared/utils/blocks/parse'
import { plutoFormFields } from '../../../layers/addons/forms/shared/utils/forms-fields'
import { parseMarkdownFile } from '../src/files'
import { runImport } from '../src/import'
import { FORMS_SITE, PNG, SITE } from './fixtures'

const KIT = join(
  import.meta.dirname,
  '../../../layers/addons/blocks/app/components/content'
)

const FORM_KIT = join(
  import.meta.dirname,
  '../../../layers/addons/forms/app/components/content'
)

const kebab = (name: string) =>
  name.replace(/([a-z\d])([A-Z])/g, '$1-$2').toLowerCase()

const camel = (name: string) =>
  name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())

async function kitBlocks(
  dir = KIT,
  pattern = /^Block[A-Z]\w*\.vue$/
): Promise<Map<string, Set<string>>> {
  const blocks = new Map<string, Set<string>>()

  for (const file of await readdir(dir)) {
    if (!pattern.test(file)) {
      continue
    }

    const source = await readFile(join(dir, file), 'utf8')
    const body = /interface Props \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? ''
    const props = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map(
      (match) => match[1]!
    )

    blocks.set(kebab(file.replace('.vue', '')), new Set(props))
  }

  return blocks
}

function walk(blocks: PlutoBlock[], visit: (block: PlutoBlock) => void) {
  for (const block of blocks) {
    visit(block)

    if (block.kind === 'component') {
      for (const slot of Object.values(block.slots)) {
        walk(slot, visit)
      }
    }
  }
}

let root: string
let kit: Map<string, Set<string>>
let bodies: Record<string, string>

beforeAll(async () => {
  kit = await kitBlocks()
  root = await mkdtemp(join(tmpdir(), 'pluto-wordpress-output-'))

  const input = join(root, 'export.xml')

  await writeFile(input, SITE)
  await runImport({
    input,
    out: join(root, 'project'),
    now: () => new Date('2026-11-16T10:00:00Z'),
    fetch: (() =>
      Promise.resolve(
        new Response(PNG, { headers: { 'content-type': 'image/png' } })
      )) as typeof fetch,
  })

  bodies = {}

  for (const name of ['home', 'about', 'about/our-team']) {
    const text = await readFile(
      join(root, 'project/content/pages', `${name}.md`),
      'utf8'
    )

    bodies[name] = parseMarkdownFile(text).body
  }
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('the kit', () => {
  it('has the 22 blocks of the landing kit', () => {
    expect(kit.size).toBe(22)
    expect(kit.has('block-section')).toBe(true)
    expect(kit.has('block-accordion-item')).toBe(true)
  })
})

describe('the generated pages parse with the block parser of core', () => {
  it('has only blocks of the kit, with props that the blocks declare', () => {
    for (const body of Object.values(bodies)) {
      const names: string[] = []

      walk(parseBlocks(body).blocks, (block) => {
        if (block.kind !== 'component') {
          return
        }

        names.push(block.name)
        expect(kit.has(block.name), `${block.name} is a block of the kit`).toBe(
          true
        )

        for (const key of block.propOrder) {
          expect(
            kit.get(block.name)!.has(camel(key)),
            `${block.name} declares the prop ${key}`
          ).toBe(true)
        }
      })

      expect(names.length).toBeGreaterThan(0)
    }
  })

  it('has no block of the kit that fell back to raw text', () => {
    for (const body of Object.values(bodies)) {
      const written = [...body.matchAll(/^:{2,}(block-[\w-]+)/gm)].length
      let parsed = 0

      walk(parseBlocks(body).blocks, (block) => {
        if (block.kind === 'component') {
          parsed++
        }

        if (block.kind === 'raw') {
          expect(block.reason).toBe('html')
        }
      })

      expect(parsed).toBe(written)
    }
  })

  it('has only sections at the top level', () => {
    for (const body of Object.values(bodies)) {
      const { blocks } = parseBlocks(body)

      expect(blocks.length).toBeGreaterThan(0)
      expect(
        blocks.every(
          (block) =>
            block.kind === 'component' && block.name === 'block-section'
        )
      ).toBe(true)
    }
  })

  it('nests the layout: sections hold columns, columns hold widgets', () => {
    const [section] = parseBlocks(bodies.home!).blocks as PlutoComponentBlock[]
    const second = (
      parseBlocks(bodies.home!).blocks as PlutoComponentBlock[]
    )[1]!
    const columns = second.slots.default![0] as PlutoComponentBlock
    const column = columns.slots.default![1] as PlutoComponentBlock

    expect(section!.name).toBe('block-section')
    expect(columns.name).toBe('block-columns')
    expect(column.name).toBe('block-column')
    expect(
      (column.slots.default as PlutoComponentBlock[]).map((block) => block.name)
    ).toEqual(['block-heading', 'block-icon-box'])
  })

  it('uses every block that the importer maps, in the home page', () => {
    const used = new Set<string>()

    walk(parseBlocks(bodies.home!).blocks, (block) => {
      if (block.kind === 'component') {
        used.add(block.name)
      }
    })

    expect([...used].sort()).toEqual(
      [
        'block-accordion',
        'block-accordion-item',
        'block-button',
        'block-column',
        'block-columns',
        'block-counter',
        'block-divider',
        'block-gallery',
        'block-heading',
        'block-icon',
        'block-icon-box',
        'block-icon-list',
        'block-icon-list-item',
        'block-image',
        'block-image-box',
        'block-section',
        'block-social-icons',
        'block-social-link',
        'block-spacer',
        'block-testimonial',
        'block-text',
        'block-video',
      ].sort()
    )
  })
})

describe('the generated forms and the pages that embed them', () => {
  let formsRoot: string
  let formKit: Map<string, Set<string>>
  let forms: Record<string, string>
  let pages: Record<string, string>

  beforeAll(async () => {
    formKit = await kitBlocks(FORM_KIT, /^(?:Form[A-Z]\w*|PlutoForm)\.vue$/)
    formsRoot = await mkdtemp(join(tmpdir(), 'pluto-wordpress-forms-output-'))

    const input = join(formsRoot, 'export.xml')

    await writeFile(input, FORMS_SITE)
    await runImport({
      input,
      out: join(formsRoot, 'project'),
      media: false,
      now: () => new Date('2026-11-16T10:00:00Z'),
    })

    const read = async (dir: string) =>
      Object.fromEntries(
        await Promise.all(
          (await readdir(join(formsRoot, 'project/content', dir))).map(
            async (file) => [
              file.replace(/\.md$/, ''),
              parseMarkdownFile(
                await readFile(
                  join(formsRoot, 'project/content', dir, file),
                  'utf8'
                )
              ).body,
            ]
          )
        )
      ) as Record<string, string>

    forms = await read('forms')
    pages = await read('pages')
  })

  afterAll(async () => {
    await rm(formsRoot, { recursive: true, force: true })
  })

  it('finds the form blocks of the forms layer', () => {
    expect([...formKit.keys()].sort()).toEqual([
      'form-checkbox',
      'form-consent',
      'form-hidden',
      'form-input',
      'form-radio',
      'form-select',
      'form-submit',
      'form-textarea',
      'pluto-form',
    ])
  })

  it('writes form bodies of form-* blocks only, with props that the blocks declare', () => {
    expect(Object.keys(forms).sort()).toEqual([
      'contact-form-1',
      'newsletter',
      'quote-request',
    ])

    for (const [handle, body] of Object.entries(forms)) {
      const names: string[] = []

      walk(parseBlocks(body).blocks, (block) => {
        if (block.kind === 'raw') {
          throw new Error(`${handle}: a block fell back to raw text`)
        }

        if (block.kind !== 'component') {
          return
        }

        names.push(block.name)
        expect(block.name, `${handle}: ${block.name}`).toMatch(/^form-/)
        expect(formKit.has(block.name)).toBe(true)

        for (const key of block.propOrder) {
          expect(
            formKit.get(block.name)!.has(camel(key)),
            `${block.name} declares the prop ${key}`
          ).toBe(true)
        }
      })

      expect(names.length, handle).toBeGreaterThan(1)
      expect(names.at(-1)).toBe('form-submit')
    }
  })

  it('writes pages that hold the kit blocks and pluto-form, with props that they declare', () => {
    const embeds: string[] = []

    for (const [path, body] of Object.entries(pages)) {
      walk(parseBlocks(body).blocks, (block) => {
        if (block.kind !== 'component') {
          return
        }

        const props =
          block.name === 'pluto-form' ? formKit.get('pluto-form') : kit.get(block.name)

        expect(props, `${path}: ${block.name} is a known block`).toBeDefined()

        if (block.name === 'pluto-form') {
          embeds.push(String(block.props.form))
        }

        for (const key of block.propOrder) {
          expect(
            props!.has(camel(key)),
            `${path}: ${block.name} declares the prop ${key}`
          ).toBe(true)
        }
      })
    }

    expect(embeds.sort()).toEqual([
      'contact-form-1',
      'newsletter',
      'quote-request',
    ])
  })

  it('has no pluto-form that points to a form that is not written', () => {
    for (const body of Object.values(pages)) {
      for (const match of body.matchAll(/::pluto-form\{form="([^"]+)"\}/g)) {
        expect(Object.keys(forms)).toContain(match[1])
      }
    }
  })

  it('gives the fields of the old Contact Form 7 form through the forms layer', async () => {
    const { fields, submitLabel } = plutoFormFields(
      await parsePlutoBlocks(forms['contact-form-1']!)
    )

    expect(submitLabel).toBe('Send it')
    expect(fields.map((field) => [field.name, field.type, field.label])).toEqual([
      ['your_name', 'text', 'Your name'],
      ['your_email', 'email', 'Your email'],
      ['your_subject', 'text', 'Subject'],
      ['your_message', 'textarea', 'Your message'],
      ['topic', 'select', 'Topic'],
      ['consent', 'consent', 'I accept the privacy policy'],
    ])
    expect(fields[0]).toMatchObject({ required: true })
    expect(fields[2]).toMatchObject({
      placeholder: 'What is it about?',
      maxLength: 80,
    })
    expect(fields[3]).toMatchObject({ minLength: 10, maxLength: 500, rows: 6 })
    expect(fields[4]!.options).toEqual([
      { value: 'sales', label: 'Sales' },
      { value: 'support', label: 'Support' },
    ])
    expect(fields[5]).toMatchObject({ required: true, link: '/privacy' })
  })

  it('gives the fields of the Elementor form through the forms layer', async () => {
    const { fields, submitLabel } = plutoFormFields(
      await parsePlutoBlocks(forms['quote-request']!)
    )

    expect(submitLabel).toBe('Get a quote')
    expect(fields.map((field) => [field.name, field.type])).toEqual([
      ['name', 'text'],
      ['email', 'email'],
      ['service', 'select'],
      ['message', 'textarea'],
      ['terms', 'consent'],
    ])
    expect(fields[0]).toMatchObject({ width: 'half', required: true })
    expect(fields[2]!.options).toEqual([
      { value: 'web', label: 'Website' },
      { value: 'shop', label: 'Shop' },
      { value: 'Other', label: 'Other' },
    ])
    expect(fields[3]).toMatchObject({ rows: 6 })
  })

  it('gives every written field a valid name', async () => {
    for (const body of Object.values(forms)) {
      const { fields } = plutoFormFields(await parsePlutoBlocks(body))

      expect(new Set(fields.map((field) => field.name)).size).toBe(fields.length)

      for (const field of fields) {
        expect(field.name).toMatch(/^[a-z][a-z0-9_]{0,39}$/)
      }
    }
  })
})
