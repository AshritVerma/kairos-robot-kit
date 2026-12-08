Put your course readings here, named `Author Year - Title` (for example `Okafor 2022 - Why friendship matters for health.pdf`). The file name is the label Kairos sees on every passage it retrieves, and the authors' names are added to the speech recognizer's key terms.

A reading is a PDF, or a plain-text (`.txt`) or Markdown (`.md`) file. A text or Markdown file counts as a reading only when it is named this way, which is why this README isn't one; a PDF always counts, and `npm run setup` warns about one with another kind of name. In a Markdown reading, heading marks, block-quote marks and comments are dropped and the rest is kept as written. A scanned PDF with no text layer has nothing to index: run it through OCR first.

Then build the embedding seed once (needs OPENAI_API_KEY, or an embeddings server of your own; see docs/models.md): `npm run seed:class-texts`. `npm run setup` copies readings in from a folder, checks their names and builds the seed for you.

No readings yet? `eval/readings/` has six short invented ones to try with: `npm run setup -- --readings ../eval/readings`.
