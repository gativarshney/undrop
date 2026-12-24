// Drives the diagram at the top of the page. It is a drawing of the idea,
// not a connection to any real server. Without this script the page still
// works: the diagram loops by itself using CSS.

(function () {
  'use strict';

  var figure = document.getElementById('failover');
  var status = document.getElementById('failover-status');
  var button = document.getElementById('failover-crash');
  if (!figure || !status || !button) return;

  var NAMES = ['A', 'B', 'C'];
  var MOVE_MS = 900;     // pause before the call shows up on another server
  var RESTART_MS = 3500; // how long a crashed server stays dark

  var nodes = figure.querySelectorAll('.node');
  var lines = figure.querySelectorAll('.line');
  if (nodes.length !== NAMES.length || lines.length !== NAMES.length) return;

  var up = [true, true, true];
  var carrying = 0;  // index of the server carrying the call, or -1 while it has none
  var stuck = false;  // true when the call found no healthy server and is waiting

  function draw() {
    for (var i = 0; i < NAMES.length; i++) {
      var state = !up[i] ? 'down' : i === carrying ? 'carrying' : 'standby';
      nodes[i].setAttribute('data-state', state);
      if (i === carrying) lines[i].setAttribute('data-on', '');
      else lines[i].removeAttribute('data-on');
    }
    if (carrying === -1) figure.setAttribute('data-call', 'broken');
    else figure.removeAttribute('data-call');
    button.setAttribute('aria-disabled', carrying === -1 ? 'true' : 'false');
  }

  // The next healthy server after `from`, going round A, B, C. -1 if none.
  function nextUp(from) {
    for (var step = 1; step <= NAMES.length; step++) {
      var i = (from + step) % NAMES.length;
      if (up[i]) return i;
    }
    return -1;
  }

  function place(previous, afterWait) {
    if (carrying !== -1) return;
    var target = nextUp(previous);
    if (target === -1) {
      stuck = true;
      status.textContent = 'Every server is down, so the call has to wait. ' +
        'A call can only move while a healthy server is left.';
      return;
    }
    stuck = false;
    carrying = target;
    status.textContent = afterWait
      ? 'Server ' + NAMES[target] + ' is back and has picked up the call.'
      : 'The call moved to server ' + NAMES[target] + '. The two people keep talking.';
    draw();
  }

  function crash() {
    if (carrying === -1) return;
    var dead = carrying;
    up[dead] = false;
    carrying = -1;
    status.textContent = 'Server ' + NAMES[dead] + ' crashed. The call has lost its path.';
    draw();

    setTimeout(function () { place(dead, false); }, MOVE_MS);

    setTimeout(function () {
      up[dead] = true;
      // If the call was stuck with no server left, this one takes it.
      if (stuck) place((dead + NAMES.length - 1) % NAMES.length, true);
      else draw();
    }, RESTART_MS);
  }

  button.addEventListener('click', crash);
  button.hidden = false;
  figure.classList.add('is-interactive');
  status.textContent = 'Server ' + NAMES[carrying] + ' is carrying the call.';
  draw();
})();
