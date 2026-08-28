// The discovery entry — what a marketplace install of pi-passport loads.
// Defaults: config at ~/.pi/passport.json, command /browse. Hosts wanting different
// options import makePiPassportExtension from the package root instead.
import makePiPassportExtension from "../src/extension.ts";

export default makePiPassportExtension();
