#include "config.hpp"
#include "control_link.hpp"
#include "log.hpp"
#include "media_server.hpp"

#include <rtc/rtc.hpp>

#include <csignal>
#include <ctime>
#include <cstdlib>
#include <exception>
#include <string>

#include <pthread.h>

int main() {
	// Block the stop signals before any thread exists. Every thread created
	// later inherits this, so only the wait below ever receives them.
	sigset_t stopSignals;
	sigemptyset(&stopSignals);
	sigaddset(&stopSignals, SIGINT);
	sigaddset(&stopSignals, SIGTERM);
	pthread_sigmask(SIG_BLOCK, &stopSignals, nullptr);

	try {
		const Config config = loadConfig();
		setLogNodeId(config.nodeId);
		rtc::InitLogger(rtc::LogLevel::Warning);

		// The link is created first and destroyed last: the media server's
		// callbacks send through it.
		ControlLink link(config.controlPort);
		MediaServer server(config, [&link](const nlohmann::json &message) { link.send(message); });

		link.start([&server](const nlohmann::json &message) { server.handle(message); },
		           [&server]() { return server.hello(); });

		std::string ips;
		for (const std::string &ip : config.advertisedIps)
			ips += (ips.empty() ? "" : ",") + ip;
		logInfo("media server started: control tcp/" + std::to_string(config.controlPort) +
		        ", media udp/" + std::to_string(config.mediaPort) + ", advertised ips [" + ips + "]");

		// The main thread wakes once a second until a stop signal arrives.
		// Its one job in between: if no coordinator has been connected for
		// the grace time, drop the calls. Without a coordinator nobody will
		// ever say that a call has ended, and it would run for ever.
		const timespec oneSecond{1, 0};
		while (sigtimedwait(&stopSignals, nullptr, &oneSecond) < 0) {
			if (link.unattendedFor().count() >= config.controlGraceSeconds && server.clear() > 0)
				logInfo("no coordinator for " + std::to_string(config.controlGraceSeconds) +
				        " seconds, calls dropped");
		}
		logInfo("stopping");

		link.stop();
		server.clear();
	} catch (const std::exception &e) {
		logError(std::string("fatal: ") + e.what());
		return EXIT_FAILURE;
	}

	return EXIT_SUCCESS;
}
