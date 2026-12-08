/**
 * The language Kairos speaks in a session (the `language` condition setting, or KAIROS_LANGUAGE;
 * docs/conditions.md). The prompts stay in English and tell the model which language to speak;
 * the few lines Kairos says without a model (fillers, fallbacks) come translated from here.
 */

export const DEFAULT_LANGUAGE = 'en';

/** A canonical BCP-47 tag ("pt-br" -> "pt-BR", "ES" -> "es"), or null if `raw` isn't one. */
export function canonicalLanguage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const tag = raw.trim();
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(tag)) return null;
  try {
    return Intl.getCanonicalLocales(tag)[0] ?? null;
  } catch {
    return null;
  }
}

/** The language subtag of a tag: "pt-BR" -> "pt". */
export function baseLanguage(tag: string): string {
  return tag.split('-')[0].toLowerCase();
}

/** English, or no language given. */
export function isEnglish(tag: string | null | undefined): boolean {
  return !tag || baseLanguage(tag) === 'en';
}

/** "es" -> "Spanish", "pt-BR" -> "Brazilian Portuguese"; the tag itself when Node has no name for it. */
export function languageName(tag: string): string {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(tag);
    return name && name !== tag ? name : tag;
  } catch {
    return tag;
  }
}

/** The prompt block that tells Kairos what language to speak in; empty for English. */
export function languageBlock(tag: string | null | undefined): string {
  if (!tag || isEnglish(tag)) return '';
  const name = languageName(tag);
  return `LANGUAGE: This discussion is in ${name} (${tag}). These instructions are in English, but say everything in natural spoken ${name}.`;
}

/** Fillers said while an answer is prepared (speaking.ts FILLER_LINES has the English ones), in the
 *  same order. A language that isn't here gets no filler. */
const FILLER_TRANSLATIONS: Record<string, string[]> = {
  es: ['A ver.', 'Buena pregunta.', 'Mmm.'],
  fr: ['Voyons voir.', 'Bonne question.', 'Hmm.'],
  de: ['Mal sehen.', 'Gute Frage.', 'Hmm.'],
  it: ['Vediamo.', 'Bella domanda.', 'Mmm.'],
  pt: ['Vamos ver.', 'Boa pergunta.', 'Hmm.'],
  nl: ['Even kijken.', 'Goede vraag.', 'Hmm.'],
};

/** The filler lines for a language other than English, or null if there are none. */
export function fillerTranslations(tag: string | null | undefined): string[] | null {
  if (!tag) return null;
  return FILLER_TRANSLATIONS[baseLanguage(tag)] ?? null;
}

/** Lines Kairos says without a model (no API key, a model error, nothing said yet), translated. */
const FIXED_LINES: Record<string, Record<string, string>> = {
  "I'm not sure right now.": {
    es: 'Ahora mismo no estoy seguro.',
    fr: "Je ne suis pas sûr pour l'instant.",
    de: 'Da bin ich mir gerade nicht sicher.',
    it: 'Al momento non ne sono sicuro.',
    pt: 'Agora não tenho certeza.',
    nl: 'Dat weet ik nu even niet zeker.',
  },
  "I had something to say, but I've lost the thread.": {
    es: 'Tenía algo que decir, pero he perdido el hilo.',
    fr: "J'avais quelque chose à dire, mais j'ai perdu le fil.",
    de: 'Ich wollte etwas sagen, aber ich habe den Faden verloren.',
    it: 'Avevo qualcosa da dire, ma ho perso il filo.',
    pt: 'Eu tinha algo a dizer, mas perdi o fio da meada.',
    nl: 'Ik wilde iets zeggen, maar ik ben de draad kwijt.',
  },
  "I haven't said anything yet.": {
    es: 'Todavía no he dicho nada.',
    fr: "Je n'ai encore rien dit.",
    de: 'Ich habe noch nichts gesagt.',
    it: 'Non ho ancora detto niente.',
    pt: 'Ainda não disse nada.',
    nl: 'Ik heb nog niets gezegd.',
  },
};

/** One of Kairos's fixed English lines in `tag`'s language; any other text, or a language without a
 *  translation, comes back unchanged. */
export function localizeFixedLine(text: string, tag: string | null | undefined): string {
  if (isEnglish(tag)) return text;
  return FIXED_LINES[text]?.[baseLanguage(tag!)] ?? text;
}
