#include "control_link.hpp"

#include "log.hpp"

#include <exception>
#include <utility>
#include <variant>

using nlohmann::json;

ControlLink::ControlLink(uint16_t port) : mPort(port) {}

void ControlLink::start(MessageHandler onMessage, HelloMaker makeHello) {
	mOnMessage = std::move(onMessage);
	mMakeHello = std::move(makeHello);

	rtc::WebSocketServer::Configuration config;
	config.port = mPort;
	mServer = std::make_unique<rtc::WebSocketServer>(config);
	mServer->onClient([this](std::shared_ptr<rtc::WebSocket> client) { accept(std::move(client)); });
}

void ControlLink::stop() {
	if (mServer)
		mServer->stop();

	std::shared_ptr<rtc::WebSocket> client;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		client = std::move(mClient);
	}
	if (client)
		client->close();
}

void ControlLink::accept(std::shared_ptr<rtc::WebSocket> client) {
	// `previous` is let go of at the end of this function, on the server's
	// own thread. That is a safe place to destroy a socket (see onClosed).
	std::shared_ptr<rtc::WebSocket> previous;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		previous = std::exchange(mClient, client);
		mAttended = true;
	}

	if (previous && previous->isOpen()) {
		logInfo("a new coordinator connection replaces the old one");
		previous->close();
	}

	// The callbacks hold the socket weakly. A strong pointer here would make
	// the socket keep itself alive for ever.
	std::weak_ptr<rtc::WebSocket> weak = client;

	client->onOpen([this, weak]() {
		logInfo("coordinator connected");
		if (auto socket = weak.lock())
			socket->send(mMakeHello().dump());
	});

	client->onMessage([this, weak](rtc::message_variant data) {
		if (!std::holds_alternative<std::string>(data))
			return; // the protocol is text only

		// A connection that has been replaced has no say any more. A late
		// "join" from it would create a peer the new connection was never
		// told about in its hello.
		{
			std::lock_guard<std::mutex> lock(mMutex);
			if (mClient != weak.lock())
				return;
		}

		json message = json::parse(std::get<std::string>(data), nullptr, false);
		if (message.is_discarded() || !message.is_object()) {
			logError("ignored a control message that is not a JSON object");
			return;
		}
		mOnMessage(message);
	});

	client->onClosed([this, weak]() {
		std::lock_guard<std::mutex> lock(mMutex);
		if (mClient != weak.lock() || !mAttended)
			return;

		// The closed socket stays in mClient until the next connection
		// replaces it. Letting go of it here would destroy the socket, and
		// the library destroys a socket's callbacks with it. That would be
		// this very function, while it is still running: a crash.
		mAttended = false;
		mAloneSince = std::chrono::steady_clock::now();
		logInfo("coordinator disconnected, calls keep running");
	});
}

void ControlLink::send(const json &message) {
	std::shared_ptr<rtc::WebSocket> client;
	{
		std::lock_guard<std::mutex> lock(mMutex);
		client = mClient;
	}

	if (!client || !client->isOpen())
		return;

	try {
		client->send(message.dump());
	} catch (const std::exception &e) {
		logError(std::string("could not send a control message: ") + e.what());
	}
}

std::chrono::seconds ControlLink::unattendedFor() {
	std::lock_guard<std::mutex> lock(mMutex);
	if (mAttended)
		return std::chrono::seconds(0);
	return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::steady_clock::now() -
	                                                        mAloneSince);
}
