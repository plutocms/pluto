import type { WxrPost } from '../src/types'
import type { PostInput } from './fixtures'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseMarkdownFile } from '../src/files'
import {
  convertCf7,
  convertElementorForm,
  formRefs,
  planForms,
  plutoName,
  scanTags,
  splitEmbeds,
} from '../src/forms'
import { runImport } from '../src/import'
import { serializeBlocks } from '../src/mdc'
import { widgetNodes } from '../src/widgets'
import { readWxr } from '../src/wxr'
import {
  CF7_HASH,
  context,
  ELEMENTOR_FORM,
  FORMS_POSTS,
  FORMS_SITE,
  phpSerialize,
  widget,
  wxrOf,
} from './fixtures'

const SITE = { title: 'Old Site', baseUrl: 'https://old.example.test' }

function post(meta: Record<string, string>, title = 'Contact'): WxrPost {
  return {
    id: 5,
    type: 'wpcf7_contact_form',
    status: 'publish',
    title,
    slug: 'contact',
    link: '',
    parent: 0,
    date: '',
    content: '',
    excerpt: '',
    attachmentUrl: '',
    menuOrder: 0,
    categories: [],
    meta,
  }
}

function cf7(template: string, meta: Record<string, string> = {}) {
  const form = convertCf7(post({ _form: template, ...meta }), SITE)

  return { ...form, mdc: serializeBlocks(form.nodes) }
}

describe('the tags of a Contact Form 7 template', () => {
  it('reads the type, the star, the name, the options and the quoted values', () => {
    const [tag] = scanTags(
      '[text* your-name placeholder "Your name" minlength:3 class:wide]'
    )

    expect(tag).toMatchObject({
      type: 'text',
      required: true,
      name: 'your-name',
      options: ['placeholder', 'minlength:3', 'class:wide'],
      values: ['Your name'],
    })
  })

  it('keeps a bracket inside a quoted value', () => {
    const tags = scanTags('[select menu "A [x]" "B"]')

    expect(tags).toHaveLength(1)
    expect(tags[0]!.values).toEqual(['A [x]', 'B'])
  })

  it('reads a closing tag, and skips a mail-tag and a bracket that does not close', () => {
    const tags = scanTags('[acceptance a]Text[/acceptance] [_site_title] [text')

    expect(tags.map((tag) => [tag.type, tag.closing])).toEqual([
      ['acceptance', false],
      ['acceptance', true],
    ])
  })

  it('has no name for a submit button', () => {
    const [tag] = scanTags('[submit class:x "Send"]')

    expect(tag).toMatchObject({
      name: undefined,
      options: ['class:x'],
      values: ['Send'],
    })
  })
})

describe('contact Form 7 fields', () => {
  it('maps text, email, tel, url, number and date to form-input with that type', () => {
    const { nodes } = cf7(
      '[text a][email b][tel c][url d][number e min:1 max:9][date f]'
    )

    expect(nodes.map((entry) => [entry.name, entry.props.type])).toEqual([
      ['form-input', undefined],
      ['form-input', 'email'],
      ['form-input', 'tel'],
      ['form-input', 'url'],
      ['form-input', 'number'],
      ['form-input', 'date'],
    ])
    expect(nodes[4]!.props).toMatchObject({ min: 1, max: 9 })
  })

  it('reads the star, the placeholder, the watermark and the limits', () => {
    const { nodes } = cf7(
      '[text* a placeholder "Your name" minlength:2 maxlength:30][email b watermark "you@example.com"][textarea c x5 maxlength:200]'
    )

    expect(nodes[0]!.props).toMatchObject({
      required: true,
      placeholder: 'Your name',
      minLength: 2,
      maxLength: 30,
    })
    expect(nodes[1]!.props).toMatchObject({
      type: 'email',
      placeholder: 'you@example.com',
    })
    expect(nodes[1]!.props.required).toBeUndefined()
    expect(nodes[2]).toMatchObject({
      name: 'form-textarea',
      props: { rows: 5, maxLength: 200 },
    })
  })

  it('takes the label from the enclosing label element', () => {
    const { nodes } = cf7('<label> Your name\n    [text* your-name] </label>')

    expect(nodes[0]!.props).toMatchObject({
      label: 'Your name',
      name: 'your_name',
    })
  })

  it('takes the label from the text before the tag', () => {
    const { nodes } = cf7(
      '<p>Your Name (required)<br />\n [text* your-name]</p>\n<p>Email: [email e]</p>\n<label>City</label>[text city]'
    )

    expect(nodes.map((entry) => entry.props.label)).toEqual([
      'Your Name',
      'Email',
      'City',
    ])
  })

  it('makes the label from the name when the template has no text', () => {
    const { nodes } = cf7('[text your-first-name][text tel-1]')

    expect(nodes.map((entry) => entry.props.label)).toEqual([
      'Your first name',
      'Tel',
    ])
  })

  it('uses a long text before the tag as the help text', () => {
    const long = 'Please tell us about your project. '.repeat(4).trim()
    const { nodes } = cf7(`<p>${long}</p>\n<p>${long} [textarea project]</p>`)

    expect(nodes[0]!.props).toMatchObject({ label: 'Project', help: long })
  })

  it('turns a name into a Pluto name, and makes repeated names unique', () => {
    expect(plutoName('your-name')).toBe('your_name')
    expect(plutoName('Phone Number')).toBe('phone_number')
    expect(plutoName('1st')).toBe('f_1st')
    expect(plutoName('---')).toBe('field')
    expect(plutoName('a'.repeat(60))).toHaveLength(40)

    const { nodes } = cf7('[text your-name][text your_name]')

    expect(nodes.map((entry) => entry.props.name)).toEqual([
      'your_name',
      'your_name_2',
    ])
  })

  it('maps a select with value|Label swapped, and the first option as the label', () => {
    const { nodes, notes } = cf7(
      '[select* topic first_as_label "Pick one" "Sales|s" "Support|p"][select m multiple "A" "B"]'
    )

    expect(nodes[0]).toMatchObject({
      name: 'form-select',
      props: {
        options: 's|Sales; p|Support',
        placeholder: 'Pick one',
        required: true,
      },
    })
    expect(notes.join('\n')).toContain('allows many choices')
  })

  it('maps a radio with its options', () => {
    const { nodes } = cf7('[radio* plan default:1 "Basic" "Pro|pro"]')

    expect(nodes[0]).toMatchObject({
      name: 'form-radio',
      props: { options: 'Basic; pro|Pro', required: true },
    })
  })

  it('maps one checkbox option to a form-checkbox', () => {
    const { nodes, notes } = cf7('[checkbox news "Send me the news"]')

    expect(nodes).toEqual([
      {
        name: 'form-checkbox',
        props: expect.objectContaining({
          label: 'Send me the news',
          name: 'news',
        }),
      },
    ])
    expect(notes).toEqual([])
  })

  it('maps many checkbox options to one checkbox each, and says why', () => {
    const { nodes, notes } = cf7(
      '<label>Interests [checkbox interests "Web" "Mobile"]</label>'
    )

    expect(
      nodes.map((entry) => [entry.name, entry.props.name, entry.props.label])
    ).toEqual([
      ['form-checkbox', 'interests_1', 'Interests: Web'],
      ['form-checkbox', 'interests_2', 'Interests: Mobile'],
    ])
    expect(notes[0]).toContain('no multi-choice field')
  })

  it('maps an acceptance with enclosed text, with the first link as a path', () => {
    const { nodes } = cf7(
      '[acceptance consent] I accept the <a href="https://old.example.test/privacy/">privacy policy</a> [/acceptance]'
    )

    expect(nodes).toEqual([
      {
        name: 'form-consent',
        props: expect.objectContaining({
          label: 'I accept the privacy policy',
          name: 'consent',
          link: '/privacy',
        }),
      },
    ])
    expect(nodes[0]!.props.required).toBeUndefined()
  })

  it('maps an acceptance in a label, and an optional one', () => {
    const { nodes } = cf7(
      '<label>[acceptance a] I agree to the <a href="/terms">terms</a></label>\n[acceptance b optional] Send me offers [/acceptance]'
    )

    expect(nodes[0]!.props).toMatchObject({
      label: 'I agree to the terms',
      link: '/terms',
    })
    expect(nodes[1]!.props).toMatchObject({
      label: 'Send me offers',
      required: false,
    })
  })

  it('maps hidden and submit', () => {
    const { nodes } = cf7('[hidden source "web"][submit "Send it"]')

    expect(nodes).toEqual([
      { name: 'form-hidden', props: { name: 'source', value: 'web' } },
      { name: 'form-submit', props: { label: 'Send it' } },
    ])
  })

  it('drops a file, a captcha and an add-on tag, with a note for each', () => {
    const { nodes, notes, fields } = cf7(
      '[text a][file* upload][captchac][captchar][recaptcha][quiz q][mailchimp x]'
    )

    expect(nodes).toHaveLength(1)
    expect(fields).toBe(1)
    expect(notes).toHaveLength(6)
    expect(notes[0]).toContain('no file upload')
    expect(notes[1]).toContain('spam protection')
    expect(notes[5]).toContain('add-on tag')
  })

  it('notes a default value that has no place in the form', () => {
    const { notes } = cf7('[text name "Ada"]')

    expect(notes).toEqual(['The default value of "name" was not kept.'])
  })

  it('writes MDC with the props that the form blocks declare', () => {
    const { mdc } = cf7('[text* your-name maxlength:20]')

    expect(mdc).toBe(
      '::form-input{label="Your name" name="your_name" required max-length="20"}\n::'
    )
  })
})

describe('contact Form 7 settings', () => {
  it('reads plain recipients, the subject with the site title, and the success message', () => {
    const form = cf7('[text a]', {
      _mail: phpSerialize({
        subject: '[_site_title] "[your-subject]"',
        recipient: 'a@old.example.test, b@old.example.test',
        body: 'x',
      }),
      _messages: phpSerialize({ mail_sent_ok: 'Thanks!' }),
    })

    expect(form.recipients).toBe('a@old.example.test, b@old.example.test')
    expect(form.recipientsNote).toBeUndefined()
    expect(form.subject).toBe('Old Site')
    expect(form.successMessage).toBe('Thanks!')
    expect(form.notes.join('\n')).toContain('mail-tags')
    expect(form.notes.join('\n')).toContain('mail body was not kept')
  })

  it('drops a mail-tag recipient and asks to set the recipients', () => {
    const form = cf7('[text a]', {
      _mail: phpSerialize({ recipient: '[_site_admin_email]' }),
    })

    expect(form.recipients).toBeUndefined()
    expect(form.recipientsNote).toContain('[_site_admin_email]')
    expect(form.recipientsNote).toContain('set "Send the email to"')
  })

  it('keeps the plain addresses next to a mail-tag, and still asks', () => {
    const form = cf7('[text a]', {
      _mail: phpSerialize({ recipient: 'a@old.example.test, [_site_admin_email]' }),
    })

    expect(form.recipients).toBe('a@old.example.test')
    expect(form.recipientsNote).toBeDefined()
  })

  it('asks to set the recipients when the mail meta is missing or broken', () => {
    expect(cf7('[text a]').recipientsNote).toContain('is empty')
    expect(cf7('[text a]', { _mail: 'not php' }).recipientsNote).toContain(
      'is empty'
    )
  })

  it('notes the auto-reply mail', () => {
    const form = cf7('[text a]', {
      _mail_2: phpSerialize({ active: true, recipient: '[your-email]' }),
    })

    expect(form.notes.join('\n')).toContain('auto-reply')
  })

  it('keeps the WordPress id and the start of the hash', () => {
    const form = cf7('[text a]', { _hash: CF7_HASH })

    expect(form.cf7).toEqual({ id: 5, hash: CF7_HASH, title: 'Contact' })
    expect(form.wordpress).toEqual({ id: 5, source: 'contact-form-7' })
  })
})

describe('the Elementor form widget', () => {
  const form = convertElementorForm(ELEMENTOR_FORM, SITE)
  const mdc = serializeBlocks(form.nodes)

  it('maps each field type, with the width, the required flag and the options', () => {
    expect(form.nodes.map((entry) => entry.name)).toEqual([
      'form-input',
      'form-input',
      'form-select',
      'form-textarea',
      'form-consent',
      'form-submit',
    ])
    expect(form.nodes[0]!.props).toMatchObject({
      label: 'Name',
      name: 'name',
      placeholder: 'Your name',
      required: true,
      width: 'half',
    })
    expect(form.nodes[1]!.props).toMatchObject({ type: 'email', width: 'half' })
    expect(form.nodes[2]!.props.options).toBe('web|Website; shop|Shop; Other')
    expect(form.nodes[3]!.props).toMatchObject({ rows: 6 })
    expect(form.nodes[4]!.props).toMatchObject({
      label: 'I accept the terms',
      link: '/terms',
    })
    expect(form.nodes[5]!.props.label).toBe('Get a quote')
    expect(form.fields).toBe(5)
  })

  it('reads the settings: the email, the subject, the message and the redirect', () => {
    expect(form.recipients).toBe('sales@old.example.test')
    expect(form.recipientsNote).toBeUndefined()
    expect(form.subject).toBe('New quote from')
    expect(form.successMessage).toBe('Thanks, we will call you.')
    expect(form.redirect).toBe('/thanks')
  })

  it('notes the dropped fields, the steps and the submit actions that it does not import', () => {
    const notes = form.notes.join('\n')

    expect(notes).toContain('Dropped the upload field "Brief"')
    expect(notes).toContain('Dropped the step field')
    expect(notes).toContain('Dropped the honeypot field')
    expect(notes).toContain('"webhook"')
    expect(notes).toContain('mail-tags')
  })

  it('writes MDC that uses only the field blocks', () => {
    expect(mdc).toContain('::form-input{label="Name" name="name"')
    expect(mdc).toContain('::form-submit{label="Get a quote"}')
  })

  it('splits a checkbox group, keeps a time field as text, and reports an unknown type', () => {
    const result = convertElementorForm(
      {
        form_fields: [
          {
            custom_id: 'extras',
            field_type: 'checkbox',
            field_label: 'Extras',
            field_options: 'Logo\nHosting',
          },
          { custom_id: 'at', field_type: 'time', field_label: 'Time' },
          { custom_id: 'x', field_type: 'rating', field_label: 'Stars' },
          {
            custom_id: 'wide',
            field_type: 'text',
            field_label: 'Wide',
            width: '33',
          },
        ],
      },
      SITE
    )

    expect(result.nodes.map((entry) => entry.props.name)).toEqual([
      'extras_1',
      'extras_2',
      'at',
      'wide',
      undefined,
    ])
    expect(result.nodes[0]!.props.label).toBe('Extras: Logo')
    expect(result.nodes[2]!.props.type).toBeUndefined()
    expect(result.nodes[3]!.props.width).toBeUndefined()
    expect(result.notes.join('\n')).toContain('no multi-choice field')
    expect(result.notes.join('\n')).toContain('became a text field')
    expect(result.notes.join('\n')).toContain('Dropped the "rating" field')
    expect(result.notes.join('\n')).toContain('width 33%')
    expect(result.recipients).toBeUndefined()
  })

  it('has no recipients when the form has no email action', () => {
    const result = convertElementorForm(
      { form_fields: [], submit_actions: ['webhook'], email_to: 'a@b.test' },
      SITE
    )

    expect(result.recipients).toBeUndefined()
    expect(result.recipientsNote).toContain('no email action')
  })
})

describe('the plan of the forms', () => {
  const wxr = readWxr(FORMS_SITE)
  const pages = wxr.posts.filter((entry) => entry.type === 'page')
  const scopes = pages.map((entry) => ({
    scope: String(entry.id),
    title: entry.title,
    elements: JSON.parse(entry.meta._elementor_data!) as never,
  }))
  const forms = planForms({
    posts: wxr.posts.filter((entry) => entry.type === 'wpcf7_contact_form'),
    scopes,
    site: SITE,
  })

  it('plans each form that is not in the trash, Contact Form 7 first', () => {
    expect(forms.map((entry) => [entry.handle, entry.kind])).toEqual([
      ['contact-form-1', 'Contact Form 7'],
      ['newsletter', 'Contact Form 7'],
      ['quote-request', 'Elementor form'],
    ])
    expect(forms[2]!.wordpress).toEqual({ source: 'elementor:21:f1' })
  })

  it('gives a clash the suffix -2, and names an unnamed Elementor form after its page', () => {
    const again = planForms({
      posts: [
        post({ _form: '[text a]' }),
        { ...post({ _form: '[text a]' }), id: 8 },
      ],
      scopes: [
        {
          scope: '1',
          title: 'Home',
          elements: [
            {
              id: 'x',
              elType: 'widget',
              widgetType: 'form',
              settings: { form_name: 'New Form' },
            },
          ],
        },
      ],
      site: SITE,
    })

    expect(again.map((entry) => entry.handle)).toEqual([
      'contact',
      'contact-2',
      'form-home',
    ])
    expect(again[2]!.title).toBe('Form (Home)')
  })

  it('skips an Elementor form that is hidden on desktop', () => {
    const hidden = planForms({
      posts: [],
      scopes: [
        {
          scope: '1',
          title: 'Home',
          elements: [
            {
              id: 'c',
              elType: 'container',
              settings: { hide_desktop: 'hidden-desktop' },
              elements: [
                { id: 'x', elType: 'widget', widgetType: 'form', settings: {} },
              ],
            },
          ],
        },
      ],
      site: SITE,
    })

    expect(hidden).toEqual([])
  })

  it('finds a form by the post id, the start of the hash, and the title', () => {
    const refs = formRefs(forms, '20')

    expect(refs.shortcode('[contact-form-7 id="5"]')).toBe('contact-form-1')
    expect(
      refs.shortcode(`[contact-form-7 id="${CF7_HASH.slice(0, 7)}" title="x"]`)
    ).toBe('contact-form-1')
    expect(refs.shortcode('[contact-form-7 title="newsletter"]')).toBe(
      'newsletter'
    )
    expect(refs.shortcode('[contact-form-7 id="999" title="Gone"]')).toBeUndefined()
    expect(refs.shortcode('[contact-form-7 id="5"] and more')).toBeUndefined()
    expect(refs.shortcode('[gallery id="5"]')).toBeUndefined()
  })

  it('finds an Elementor form by the page and the element', () => {
    expect(formRefs(forms, '21').elementor('f1')).toBe('quote-request')
    expect(formRefs(forms, '20').elementor('f1')).toBeUndefined()
  })
})

describe('the embeds', () => {
  const wxr = readWxr(FORMS_SITE)
  const forms = planForms({
    posts: wxr.posts.filter((entry) => entry.type === 'wpcf7_contact_form'),
    scopes: [],
    site: SITE,
  })
  const refs = formRefs(forms, '20')

  function run(type: string, settings: Record<string, unknown>, id?: string) {
    const ctx = context({ forms: refs })
    const element = { ...widget(type, settings), id: id ?? type }

    return { ctx, nodes: widgetNodes(ctx, element) }
  }

  it('turns a shortcode widget that is a form shortcode into the form block', () => {
    const { nodes, ctx } = run('shortcode', {
      shortcode: '[contact-form-7 id="6" title="Newsletter"]',
    })

    expect(nodes).toEqual([{ name: 'pluto-form', props: { form: 'newsletter' } }])
    expect(serializeBlocks(nodes)).toBe('::pluto-form{form="newsletter"}\n::')
    expect(ctx.report.placeholders).toEqual([])
  })

  it('keeps the placeholder for a form that is not in the export, and for any other shortcode', () => {
    for (const code of [
      '[contact-form-7 id="999"]',
      '[gallery ids="1,2"]',
    ]) {
      const { nodes, ctx } = run('shortcode', { shortcode: code })

      expect(nodes[0]!.name).toBe('block-text')
      expect(nodes[0]!.text).toContain('Not imported: the shortcode')
      expect(ctx.report.shortcodes).toEqual([code])
    }
  })

  it('turns an Elementor form widget into the form block', () => {
    const quote = {
      ...forms[0]!,
      handle: 'quote',
      wordpress: { source: 'elementor:9:f1' },
    }
    const ctx = context({ forms: formRefs([quote], '9') })
    const nodes = widgetNodes(ctx, { ...widget('form', {}), id: 'f1' })

    expect(nodes).toEqual([{ name: 'pluto-form', props: { form: 'quote' } }])
  })

  it('keeps the placeholder for an Elementor form that was not planned', () => {
    const { nodes, ctx } = run('form', {}, 'zzz')

    expect(nodes[0]!.text).toContain('the Elementor widget "form"')
    expect(ctx.report.unknownWidgets).toEqual({ form: 1 })
  })

  it('splits a text at a paragraph that is only the shortcode: text, the form, text', () => {
    const { nodes, ctx } = run('text-editor', {
      editor: `<p>Write to us.</p>\n<p>[contact-form-7 id="${CF7_HASH.slice(0, 7)}"]</p>\n<p>We answer in a day.</p>`,
      align: 'center',
    })

    expect(nodes).toEqual([
      {
        name: 'block-text',
        props: expect.objectContaining({ align: 'center' }),
        text: 'Write to us.',
      },
      { name: 'pluto-form', props: { form: 'contact-form-1' } },
      {
        name: 'block-text',
        props: expect.objectContaining({ align: 'center' }),
        text: 'We answer in a day.',
      },
    ])
    expect(ctx.report.shortcodes).toEqual([])
  })

  it('gives only the form block when the text is only the shortcode', () => {
    const { nodes } = run('text-editor', {
      editor: '<p>[contact-form-7 id="5"]</p>',
    })

    expect(nodes).toEqual([{ name: 'pluto-form', props: { form: 'contact-form-1' } }])
  })

  it('reads a shortcode alone on a line of a text with no tags', () => {
    expect(
      splitEmbeds('Before\n[contact-form-7 id="5"]\nAfter', refs)
    ).toEqual(['Before\n', { handle: 'contact-form-1' }, '\nAfter'])
  })

  it('keeps a shortcode inside other text, and reports it', () => {
    const { nodes, ctx } = run('text-editor', {
      editor: '<p>Call us [contact-form-7 id="5"] now.</p>',
    })

    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.name).toBe('block-text')
    expect(nodes[0]!.text).toContain('contact-form-7 id="5"')
    expect(ctx.report.shortcodes).toEqual(['[contact-form-7 id="5"]'])
  })

  it('keeps a paragraph shortcode of a form that is not in the export', () => {
    const { nodes, ctx } = run('text-editor', {
      editor: '<p>Hi</p><p>[contact-form-7 id="999"]</p>',
    })

    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.name).toBe('block-text')
    expect(ctx.report.shortcodes).toEqual(['[contact-form-7 id="999"]'])
  })

  it('does not change a text when the context has no forms', () => {
    const ctx = context()
    const nodes = widgetNodes(
      ctx,
      widget('text-editor', { editor: '<p>[contact-form-7 id="5"]</p>' })
    )

    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.name).toBe('block-text')
  })
})

let root: string
let input: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pluto-wordpress-forms-'))
  input = join(root, 'export.xml')
  await writeFile(input, FORMS_SITE)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const out = () => join(root, 'project')

async function importForms(
  options: { dryRun?: boolean; force?: boolean; xml?: string } = {}
) {
  if (options.xml) {
    await writeFile(input, options.xml)
  }

  return runImport({
    input,
    out: out(),
    media: false,
    now: () => new Date('2026-11-16T10:00:00Z'),
    dryRun: options.dryRun,
    force: options.force,
  })
}

async function read(path: string) {
  return parseMarkdownFile(await readFile(join(out(), path), 'utf8'))
}

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const nested = await Promise.all(
    entries.map(async (entry) =>
      entry.isDirectory()
        ? (await files(join(dir, entry.name))).map(
            (name) => `${entry.name}/${name}`
          )
        : [entry.name]
    )
  )

  return nested.flat().sort()
}

describe('writing the forms', () => {
  it('writes one file for each form, in content/forms', async () => {
    const result = await importForms()

    expect(await files(join(out(), 'content/forms'))).toEqual([
      'contact-form-1.md',
      'newsletter.md',
      'quote-request.md',
    ])
    expect(result.forms.map((form) => form.action)).toEqual([
      'written',
      'written',
      'written',
    ])
  })

  it('writes the frontmatter of a Contact Form 7 form', async () => {
    await importForms()

    const form = await read('content/forms/contact-form-1.md')

    expect(form.frontmatter).toEqual({
      title: 'Contact form 1',
      slug: 'contact-form-1',
      recipients: 'hello@old.example.test',
      subject: 'Example',
      successMessage: 'Thank you for your message.',
      wordpress: { id: 5, source: 'contact-form-7' },
    })
    expect(form.body).toContain('::form-input{label="Your name"')
    expect(form.body).toContain('::form-submit{label="Send it"}')
  })

  it('writes the frontmatter of an Elementor form, with the redirect and the source', async () => {
    await importForms()

    const form = await read('content/forms/quote-request.md')

    expect(form.frontmatter).toEqual({
      title: 'Quote request',
      slug: 'quote-request',
      recipients: 'sales@old.example.test',
      subject: 'New quote from',
      successMessage: 'Thanks, we will call you.',
      redirect: '/thanks',
      wordpress: { source: 'elementor:21:f1' },
    })
  })

  it('leaves out the recipients when the old form has none to keep', async () => {
    await importForms({
      xml: wxrOf([
        {
          id: 5,
          type: 'wpcf7_contact_form',
          title: 'Contact',
          slug: 'contact',
          meta: {
            _form: '[text a]',
            _mail: phpSerialize({ recipient: '[_site_admin_email]' }),
          },
        },
      ]),
    })

    expect(
      (await read('content/forms/contact.md')).frontmatter
    ).not.toHaveProperty('recipients')
  })

  it('puts the form block in the pages, where the form was', async () => {
    await importForms()

    const contact = (await read('content/pages/contact.md')).body
    const quote = (await read('content/pages/quote.md')).body
    const lost = (await read('content/pages/lost.md')).body

    expect(contact).toMatch(
      /Write to us\.\n::\n\n::pluto-form\{form="contact-form-1"\}\n::\n\n::block-text\nWe answer in a day\./
    )
    expect(quote).toContain('::pluto-form{form="newsletter"}')
    expect(quote).toContain('::pluto-form{form="quote-request"}')
    expect(quote).toContain('Call us')
    expect(lost).toContain('Not imported: the shortcode')
  })

  it('writes the form of a page whose file is already there, and does not write the page again', async () => {
    await importForms()
    await writeFile(
      join(out(), 'content/pages/quote.md'),
      '---\ntitle: Mine\nwordpress:\n  id: 99\n---\n\nmine\n'
    )

    const again = await importForms({ force: false })

    expect(again.pages.find((page) => page.path === 'quote')!.action).toBe(
      'conflict'
    )
    expect(again.forms.map((form) => form.action)).toEqual([
      'skipped',
      'skipped',
      'skipped',
    ])
  })

  it('skips a form that is already there, by the WordPress id and by the source', async () => {
    await importForms()

    const again = await importForms()

    expect(again.forms.map((form) => form.action)).toEqual([
      'skipped',
      'skipped',
      'skipped',
    ])
    expect(again.forms[0]!.reason).toContain('same WordPress id')
  })

  it('does not write over a file that is not from this form, unless --force', async () => {
    await importForms()
    await writeFile(
      join(out(), 'content/forms/newsletter.md'),
      '---\ntitle: Mine\nwordpress:\n  id: 1\n---\n\nmine\n'
    )
    await writeFile(
      join(out(), 'content/forms/quote-request.md'),
      '---\ntitle: Mine\n---\n\nmine\n'
    )

    const again = await importForms()

    expect(again.forms.map((form) => form.action)).toEqual([
      'skipped',
      'conflict',
      'conflict',
    ])
    expect(
      await readFile(join(out(), 'content/forms/newsletter.md'), 'utf8')
    ).toContain('mine')

    const forced = await importForms({ force: true })

    expect(forced.forms.map((form) => form.action)).toEqual([
      'written',
      'written',
      'written',
    ])
    expect((await read('content/forms/newsletter.md')).frontmatter.title).toBe(
      'Newsletter'
    )
  })

  it('writes nothing on a dry run, and plans the forms', async () => {
    const result = await importForms({ dryRun: true })

    expect(await files(out())).toEqual([])
    expect(result.forms.map((form) => form.action)).toEqual([
      'planned',
      'planned',
      'planned',
    ])
    expect(result.report).toContain('- Forms to import: 3')
  })

  it('names a form file with a clash -2', async () => {
    const xml = wxrOf([
      {
        id: 5,
        type: 'wpcf7_contact_form',
        title: 'A',
        slug: 'contact',
        meta: { _form: '[text a]' },
      },
      {
        id: 6,
        type: 'wpcf7_contact_form',
        title: 'B',
        slug: 'contact',
        meta: { _form: '[text b]' },
      },
    ])

    await importForms({ xml })

    expect(await files(join(out(), 'content/forms'))).toEqual([
      'contact-2.md',
      'contact.md',
    ])
  })

  it('imports forms from an export with no page', async () => {
    const post: PostInput = FORMS_POSTS[1]!
    const result = await importForms({ xml: wxrOf([post]) })

    expect(result.pages).toEqual([])
    expect(result.forms.map((form) => form.handle)).toEqual(['newsletter'])
  })
})

describe('forms in a footer and in a page JSON', () => {
  const widgetForm = {
    id: 'ff',
    elType: 'widget',
    widgetType: 'form',
    settings: {
      form_name: 'Footer signup',
      form_fields: [{ custom_id: 'email', field_type: 'email', required: 'true' }],
      email_to: 'a@old.example.test',
    },
  }

  it('imports the form of the footer, and embeds it in the footer area', async () => {
    const result = await importForms({
      xml: wxrOf([
        {
          id: 21,
          type: 'elementor-hf',
          title: 'Footer',
          meta: {
            ehf_template_type: 'type_footer',
            _elementor_data: JSON.stringify([
              { id: 'c', elType: 'container', settings: {}, elements: [widgetForm] },
            ]),
          },
        },
      ]),
    })

    expect(result.forms.map((form) => form.handle)).toEqual(['footer-signup'])
    expect(
      (await read('content/forms/footer-signup.md')).frontmatter.wordpress
    ).toEqual({ source: 'elementor:21:ff' })
    expect((await read('content/areas/footer.md')).body).toContain(
      '::pluto-form{form="footer-signup"}'
    )
  })

  it('imports the form of an Elementor page JSON', async () => {
    input = join(root, 'page-7.json')
    await writeFile(
      input,
      JSON.stringify({
        title: 'Quote',
        type: 'page',
        content: [{ id: 'c', elType: 'container', settings: {}, elements: [widgetForm] }],
      })
    )

    const result = await importForms()

    expect(result.forms.map((form) => form.handle)).toEqual(['footer-signup'])
    expect(
      (await read('content/forms/footer-signup.md')).frontmatter.wordpress
    ).toEqual({ source: 'elementor:7:ff' })
    expect((await read('content/pages/quote.md')).body).toContain(
      '::pluto-form{form="footer-signup"}'
    )
  })
})

describe('the report of the forms', () => {
  it('has a Forms section with the sources, the notes, the recipients and the layer', async () => {
    const { report } = await importForms({ dryRun: true })

    expect(report).toContain('- Forms to import: 3')
    expect(report).toContain('## Forms')
    expect(report).toContain('3 forms (2 Contact Form 7, 1 Elementor).')
    expect(report).toContain('`@plutocms/forms`')
    expect(report).toContain('`@plutocms/supabase-forms`')
    expect(report).toContain('Contact Form 7, post 5')
    expect(report).toContain('Elementor form on "Quote"')
    expect(report).toContain('- Recipients: hello@old.example.test')
    expect(report).toContain('- Recipients to set: ')
    expect(report).toContain('Dropped the upload field "Brief"')
  })

  it('lists WPForms and Ninja Forms in the not imported list, and no trashed form', async () => {
    const { report, others } = await importForms({ dryRun: true })

    expect(others.map((item) => [item.kind, item.title])).toEqual(
      expect.arrayContaining([
        ['WPForms forms', 'WPForms contact'],
        ['Ninja Forms forms', 'Ninja contact'],
      ])
    )
    expect(report).toContain('WPForms forms (1)')
    expect(report).not.toContain('Old form')
  })

  it('says that no form was found', async () => {
    const { report } = await importForms({ dryRun: true, xml: wxrOf([]) })

    expect(report).toContain('## Forms\n\nNo forms were found.')
    expect(report).toContain('- Forms to import: 0')
  })
})
