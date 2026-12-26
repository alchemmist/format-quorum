// Per-language editor support that the frontend bundles: a display label, the
// CodeMirror syntax extension, and a playground demo sample.
//
// The backend formatter registry (`formatters.ts` / GET /api/formatters) says
// *which* languages have formatters; this table provides the editor-side support
// for the languages the app can highlight. Adding a language = one entry here
// (+ bundling its CodeMirror module) plus registering a formatter on the backend.
import type { Extension } from '@codemirror/state'
import { StreamLanguage } from '@codemirror/language'
import demoCpp from './demo.cpp?raw'
import demoPy from './demo.py?raw'
import demoRs from './demo.rs?raw'
import demoJs from './demo.js?raw'
import demoTs from './demo.ts?raw'
import demoJson from './demo.json?raw'
import demoCss from './demo.css?raw'
import demoHtml from './demo.html?raw'
import demoMd from './demo.md?raw'
import demoYaml from './demo.yaml?raw'
import demoJava from './demo.java?raw'
import demoSh from './demo.sh?raw'
import demoToml from './demo.toml?raw'

export interface LanguageDef {
  label: string // display name, e.g. "C++"
  cm: () => Promise<Extension> // CodeMirror language extension factory
  demo: string // playground sample
}

export const LANGUAGE_DEFS: Record<string, LanguageDef> = {
  cpp: { label: 'C++', cm: async () => (await import('@codemirror/lang-cpp')).cpp(), demo: demoCpp as string },
  python: { label: 'Python', cm: async () => (await import('@codemirror/lang-python')).python(), demo: demoPy as string },
  rust: { label: 'Rust', cm: async () => (await import('@codemirror/lang-rust')).rust(), demo: demoRs as string },
  javascript: { label: 'JavaScript', cm: async () => (await import('@codemirror/lang-javascript')).javascript(), demo: demoJs as string },
  typescript: {
    label: 'TypeScript',
    cm: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
    demo: demoTs as string,
  },
  json: { label: 'JSON', cm: async () => (await import('@codemirror/lang-json')).json(), demo: demoJson as string },
  css: { label: 'CSS', cm: async () => (await import('@codemirror/lang-css')).css(), demo: demoCss as string },
  html: { label: 'HTML', cm: async () => (await import('@codemirror/lang-html')).html(), demo: demoHtml as string },
  markdown: { label: 'Markdown', cm: async () => (await import('@codemirror/lang-markdown')).markdown(), demo: demoMd as string },
  yaml: { label: 'YAML', cm: async () => (await import('@codemirror/lang-yaml')).yaml(), demo: demoYaml as string },
  java: { label: 'Java', cm: async () => (await import('@codemirror/lang-java')).java(), demo: demoJava as string },
  shell: { label: 'Shell', cm: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell), demo: demoSh as string },
  toml: { label: 'TOML', cm: async () => StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml), demo: demoToml as string },
}

export const hasLanguage = (lang: string): boolean => lang in LANGUAGE_DEFS
export const languageLabel = (lang: string): string => LANGUAGE_DEFS[lang]?.label ?? lang
export const languageDemo = (lang: string): string => LANGUAGE_DEFS[lang]?.demo ?? ''
export const bundledLanguages = (): string[] => Object.keys(LANGUAGE_DEFS)
