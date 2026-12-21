import { spawn } from "node:child_process";

export function runTirion(prompt, options = {}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("A non-empty Tirion prompt is required.");
  }

  const executable = process.env.TIRION_EXE || "tirion";
  const timeoutMs = options.timeoutMs ?? 120000;
  const access = options.access ?? "manual";
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  return new Promise((resolve, reject) => {
    const child = spawn(
      executable,
      ["--prompt", prompt, "--access", access],
      {
        shell: false,
        windowsHide: true,
        cwd,
        env
      }
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Tirion timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 1000000) {
        child.kill();
        finish(new Error("Tirion stdout exceeded the 1 MB limit."));
      }
    });

    child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 1000000) {
        child.kill();
        finish(new Error("Tirion stderr exceeded the 1 MB limit."));
      }
    });

    child.on("error", error => {
      finish(new Error(`Unable to launch Tirion: ${error.message}`));
    });

    child.on("close", code => {
      if (code !== 0) {
        finish(new Error(
          `Tirion exited with code ${code}.\n${stderr}\n${stdout}`
        ));
        return;
      }

      finish(null, {
        exitCode: code,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}
