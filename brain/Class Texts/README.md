Put your course readings here as PDFs named `Author Year - Title.pdf` (for example `Okafor 2022 - Why friendship matters for health.pdf`). The file name is the label Kairos sees on every passage it retrieves, and the authors' names are added to the speech recognizer's key terms.

Then build the embedding seed once (needs OPENAI_API_KEY, or an embeddings server of your own; see docs/models.md): `npm run seed:class-texts`. `npm run setup` copies readings in from a folder, checks their names and builds the seed for you.
