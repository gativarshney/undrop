#pragma once

#include <nlohmann/json.hpp>
#include <rtc/rtc.hpp>

#include <chrono>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>

// The control link: a WebSocket server that the coordinator connects to.
// JSON text messages travel in both directions (see docs/PROTOCOL.md).
//
// Audio does not pass through this link, so losing it does not end a call.
// The calls keep running. When a coordinator connects again, the first thing
// it is sent is a "hello" that lists every peer this media server holds, and
// the coordinator decides which of them should stay.
//
// Only one connection is used at a time. A new one replaces the old one.
class ControlLink {
public:
	using MessageHandler = std::function<void(const nlohmann::json &)>;
	// Builds the "hello" message for a coordinator that has just connected.
	using HelloMaker = std::function<nlohmann::json()>;

	explicit ControlLink(uint16_t port);

	void start(MessageHandler onMessage, HelloMaker makeHello);
	void stop();

	// Safe to call from any thread. Does nothing while no one is connected.
	void send(const nlohmann::json &message);

	// How long there has been no coordinator. Zero while one is connected.
	std::chrono::seconds unattendedFor();

private:
	void accept(std::shared_ptr<rtc::WebSocket> client);

	const uint16_t mPort;
	MessageHandler mOnMessage;
	HelloMaker mMakeHello;

	std::mutex mMutex; // guards the three fields below
	// The newest connection. It may already be closed: see onClosed in the
	// .cpp file for why a closed socket is kept until the next one arrives.
	std::shared_ptr<rtc::WebSocket> mClient;
	bool mAttended = false; // true while mClient is a live connection
	std::chrono::steady_clock::time_point mAloneSince = std::chrono::steady_clock::now();
	std::unique_ptr<rtc::WebSocketServer> mServer;
};
