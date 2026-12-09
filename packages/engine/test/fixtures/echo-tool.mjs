// Test fixture for the tool registry: answers --help and prints its argv and cwd as JSON.
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('echo-tool: prints its arguments as JSON');
  process.exit(0);
}
if (args.includes('--fail')) {
  console.error('echo-tool: failing as requested');
  process.exit(3);
}
console.log(JSON.stringify({ argv: args, cwd: process.cwd() }));
