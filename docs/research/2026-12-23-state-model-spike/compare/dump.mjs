import { make } from '../compare/gen-subjects.mjs'
const [seed]=process.argv.slice(2).map(Number),kinds=['invariant','reachability','recoverability','eventually','absence'];for(const x of make(seed,kinds[seed%5]).batch)console.log(x.kind,JSON.stringify(x.data))
