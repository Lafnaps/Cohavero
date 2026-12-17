// Wait for guardian ownership before any application code or child process starts.
let started = false;
let ownership = "";
const deadline = setTimeout(() => process.exit(2), 10000);
process.stdin.setEncoding("utf8");
const receive = async (chunk) => {
  ownership += chunk;
  if (ownership.length > 32) process.exit(2);
  if (!ownership.includes("\n")) return;
  if (ownership !== "OWNED\n" && ownership !== "OWNED\r\n") process.exit(2);
  started = true;
  clearTimeout(deadline);
  process.stdin.removeListener("data", receive);
  process.stdin.pause();
  try {
    await import("../src/" + process.argv[2] + ".ts");
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
};
process.stdin.on("data", receive);
process.stdin.once("error", () => process.exit(2));
process.stdin.once("end", () => {
  if (!started) process.exit(2);
});
