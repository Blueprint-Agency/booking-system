/** `sanitize-html` ships no types: the part of it `services/workshops/description.ts` uses. */
declare module 'sanitize-html' {
  type Attributes = Record<string, string>
  type Transform = (tagName: string, attribs: Attributes) => { tagName: string; attribs: Attributes }
  interface Options {
    allowedTags: string[]
    allowedAttributes: Record<string, string[]>
    allowedSchemes: string[]
    allowProtocolRelative: boolean
    /** Given each run of text already escaped; what it answers goes out as it is. */
    textFilter: (text: string) => string
    /** A function, or the name of the tag to put in its place. */
    transformTags: Record<string, string | Transform>
  }
  export default function sanitizeHtml(dirty: string, options: Options): string
}
