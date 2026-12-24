// Lets a test stop and start the system's containers, by talking to Docker
// itself over its socket (mounted into the test container in
// docker-compose.yml). This is how a test makes a real crash happen.

import http from "node:http";

function docker(method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: "/var/run/docker.sock", method, path }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

// Docker Compose names a container "<project>-<service>-1".
const containerOf = (service: string) => `undrop-${service}-1`;

async function act(service: string, action: string): Promise<void> {
  const { status, body } = await docker("POST", `/containers/${containerOf(service)}/${action}`);
  // 204 is "done", 304 is "it was already like that".
  if (status !== 204 && status !== 304) {
    throw new Error(`docker ${action} of ${service} failed with ${status}: ${body}`);
  }
}

// How often Docker had to start this container again because its process
// died by itself. A test uses it to prove that nothing crashed.
export async function restartCount(service: string): Promise<number> {
  const { status, body } = await docker("GET", `/containers/${containerOf(service)}/json`);
  if (status !== 200) throw new Error(`docker inspect of ${service} failed with ${status}: ${body}`);
  return (JSON.parse(body) as { RestartCount: number }).RestartCount;
}

// Ends the process at once, with no chance to clean up. Like a crash.
// Docker does not start it again by itself after this.
export const kill = (service: string) => act(service, "kill?signal=SIGKILL");

// Starts a container that is not running. Does nothing if it is.
//
// Docker may be starting the same container at this very moment, because a
// crashed one is restarted automatically. The two then collide and Docker
// reports an error about a port in use. So a failed start is tried again
// a few times before it counts.
export async function start(service: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await act(service, "start");
    } catch (error) {
      if (attempt === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

// Freezes every process in the container. Nothing is closed: its network
// connections stay open and simply go quiet. This is what a hung program or
// a cut network cable looks like from the outside.
export const pause = (service: string) => act(service, "pause");

// Lets a frozen container run again. Does nothing if it was not frozen.
export async function unpause(service: string): Promise<void> {
  const { status, body } = await docker("POST", `/containers/${containerOf(service)}/unpause`);
  if (status !== 204 && !body.includes("not paused")) {
    throw new Error(`docker unpause of ${service} failed with ${status}: ${body}`);
  }
}

// Stops the process and starts it again, with no time to shut down nicely.
export const restart = (service: string) => act(service, "restart?t=0");
