// State machines: a function of the user's that says before every request how a task goes on. It only
// decides; whatever it wants done is judged and run by pleico. So it gets a process that can't read a
// file, start a program or see an environment, and that ends after each call. It may ask the internet, but
// nothing else (states-net.mjs). That keeps a script from accidents; a wicked one is kept out by the user,
// who has to allow it, and by the approver, who is asked before a task tries one.
//
//   POST /states/next    {machine, script, events, state, json, contexts, memory, task, since} -> what settle() makes of its answer
//   POST /states/replay  {machine, script, events, task, json} -> {steps, stayed}; without fetch
//   Both answer {problem} if the script is at fault.
import { fork } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [CHILD, NET] = ["states-child.mjs", "states-net.mjs"].map((f) => realpathSync(fileURLToPath(new URL(f, import.meta.url))));

/** `limit`: how long the function may work. Waiting for the internet has a limit of its own, `online`. */
export function runState(job, limit = job.replay ? 30000 : 10000, online = 60000) {
  return new Promise((resolve) => {
    const child = fork(CHILD, { execArgv: ["--permission", `--allow-fs-read=${CHILD}`, `--allow-fs-read=${NET}`, "--experimental-vm-modules", "--no-warnings", "--max-old-space-size=1024"], env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let said = "", late = "", waiting = 0, timer, since;
    const left = { work: limit, net: online };
    // Only one of the two clocks runs at a time.
    const tick = (of) => {
      clearTimeout(timer);
      since = performance.now();
      timer = setTimeout(() => { late = of === "net" ? `the function waited longer than ${online / 1000} seconds for the internet` : `the function took longer than ${limit / 1000} seconds`; child.kill("SIGKILL"); }, Math.max(left[of], 1));
    };
    child.stderr.on("data", (d) => { said = (said + d).slice(-2000); });
    tick("work");
    const end = (answer) => { clearTimeout(timer); resolve(answer); };
    child.on("message", (m) => {
      if (!m.busy) { end(m); return child.kill("SIGKILL"); }
      const before = waiting ? "net" : "work";
      waiting += m.busy;
      const now = waiting ? "net" : "work";
      if (now !== before) { left[before] -= performance.now() - since; tick(now); }
    });
    child.once("error", (e) => end({ problem: e.message }));
    child.once("close", () => end({ problem: late || `the function's process ended: ${said.trim().split("\n").at(-1) || "without a word"}` }));
    child.send(job, () => {});
  });
}

export const stateRoutes = { "/states/next": (job) => runState({ ...job, replay: false, local: false }), "/states/replay": (job) => runState({ ...job, replay: true, local: false }) };
