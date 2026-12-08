// Imported first by tests that compare prompts with what is on file: they are written for
// the kit's own name, whatever KAIROS_NAME a brain/.env on this computer gives. An empty
// value set here wins over .env (dotenv leaves a variable that is already set alone).
process.env.KAIROS_NAME = '';
process.env.KAIROS_NAME_HEARD_AS = '';
