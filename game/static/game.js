(function () {
  'use strict';

  var W = 960;
  var H = 540;
  var FONT = 'PressStart';
  var STORE = 'beat-market-makers-v1';
  var TUTORIAL_STORE = 'beat-market-makers-tutorial-v2';
  var DEFAULT_COOLDOWN_MS = 5000;
  var SHIFT_DURATION_MS = 90000;
  var COLORS = {
    ink: 0x0d1021, black: 0x080914, navy: 0x1d2447, purple: 0x3a2864,
    cyan: 0x24d6df, magenta: 0xf43f9e, gold: 0xffd166, orange: 0xff8c42,
    red: 0xef476f, green: 0x62e6a7, white: 0xf4f1de, slate: 0x8996b8
  };
  var NAMES = ['maker', 'momentum', 'contrarian', 'random', 'player'];
  var audioUnlocked = false;

  var COPY = {
    rekt: [
      'You are the exit liquidity.',
      'The maker thanks you for your donation.',
      'Congratulations, you ARE the spread.',
      "Somebody knew something. It wasn't you.",
      'Fed. Not the central bank kind.'
    ],
    spread: [
      'You paid the toll. The troll says thanks.',
      'Perfectly average. The house loves average.'
    ],
    informed: [
      'Suspiciously good. The compliance bear is watching.',
      'Did you just out-trade an octopus?'
    ]
  };
  var BOT_INFO = {
    maker: {
      title: 'MAKER // PASSIVE HOUSE', color: '#ffd166',
      line1: 'BUYS BID / SELLS ASK', line2: 'STARTS WITH SPREAD EDGE'
    },
    momentum: {
      title: 'MOMENTUM // CHASER', color: '#62e6a7',
      line1: 'BUYS AFTER UPTICKS', line2: 'SELLS AFTER DOWNTICKS'
    },
    contrarian: {
      title: 'CONTRARIAN // FADER', color: '#f4f1de',
      line1: 'SELLS AFTER UPTICKS', line2: 'BUYS AFTER DOWNTICKS'
    },
    random: {
      title: 'RANDOM // COIN FLIP', color: '#f43f9e',
      line1: 'RANDOM BUY OR SELL', line2: 'CROSSES / PAYS SPREAD'
    }
  };
  var BOT_EMOTION_ROWS = {
    maker: { happy: 5, sad: 6, taunt: 7, worried: 8 },
    momentum: { happy: 9, sad: 10, taunt: 11, worried: 12 },
    contrarian: { happy: 13, sad: 14, taunt: 15, worried: 16 },
    random: { happy: 17, sad: 18, taunt: 19, worried: 20 }
  };
  // Classic arcade reactions are short one-shots, with hand-authored holds on
  // anticipation, impact, and settle frames. Repeating a four-pose strip at a
  // uniform rate makes the actor snap back to its first pose like a slideshow.
  var BOT_EMOTION_TIMING = {
    happy: { frames: [0, 0, 1, 2, 2, 2, 3, 3], frameRate: 12 },
    sad: { frames: [0, 1, 1, 2, 2, 2, 2, 3, 3], frameRate: 9 },
    taunt: { frames: [0, 0, 1, 1, 2, 2, 2, 2, 3, 3], frameRate: 12 },
    worried: { frames: [0, 1, 1, 2, 2, 2, 3, 3, 3], frameRate: 14 }
  };
  var BOT_REACTIONS = {
    maker: {
      profit: ['house edge, house party.', 'spread rent just cleared.'],
      loss: ['inventory has feelings now.', 'that quote was expensive.'],
      playerDown: ['thanks for the liquidity.', 'your donation cleared.'],
      playerUp: ['who leaked you the alpha?', 'that was not in the model.']
    },
    momentum: {
      profit: ['green candle. green chili.', 'trend says I am a genius.'],
      loss: ['the trend betrayed me!', 'false breakout. rude.'],
      playerDown: ['try keeping up, snack.', 'you chased the wrong dog.'],
      playerUp: ['wait, you read candles?', 'stop front-running my vibe.']
    },
    contrarian: {
      profit: ['consensus disappoints again.', 'faded it. naturally.'],
      loss: ['I faded the wrong crowd.', 'coffee, meet drawdown.'],
      playerDown: ['I sold your confidence.', 'popular trade. tragic ending.'],
      playerUp: ['statistical anomaly.', 'I need stronger coffee.']
    },
    random: {
      profit: ['skill. definitely skill.', 'the coin has alpha.'],
      loss: ['the coin is under review.', 'variance has eight arms.'],
      playerDown: ['even blindfolded. wow.', 'my keyboard called that.'],
      playerUp: ['the coin objects!', 'panic is a strategy too.']
    }
  };

  function freshState() {
    return {
      handle: '', symbol: 'BTC-USD', pending: [], sessionStarted: 0,
      stats: { trades: 0, pnl: 0, bpsTotal: 0 }, recent: [], rektStreak: 0
    };
  }

  function loadState() {
    try {
      var state = Object.assign(freshState(), JSON.parse(localStorage.getItem(STORE) || '{}'));
      state.stats = Object.assign(freshState().stats, state.stats || {});
      state.pending = Array.isArray(state.pending) ? state.pending : [];
      state.recent = Array.isArray(state.recent) ? state.recent.slice(0, 3) : [];
      return state;
    } catch (_) {
      return freshState();
    }
  }

  function saveState(state) {
    localStorage.setItem(STORE, JSON.stringify(state));
  }

  function txt(scene, x, y, value, size, color, origin) {
    var readableSize = Math.max(size || 10, 8);
    var text = scene.add.text(x, y, value, {
      fontFamily: FONT,
      fontSize: String(readableSize) + 'px',
      color: color || '#f4f1de',
      lineSpacing: 7,
      align: 'center',
      resolution: 3
    });
    text.setOrigin(origin === undefined ? 0.5 : origin);
    return text;
  }

  function panel(scene, x, y, w, h, stroke, alpha) {
    var g = scene.add.graphics();
    g.fillStyle(COLORS.black, alpha === undefined ? 0.86 : alpha);
    g.fillRect(x, y, w, h);
    g.lineStyle(2, stroke || COLORS.purple, 1);
    g.strokeRect(x, y, w, h);
    g.lineStyle(1, COLORS.white, 0.14);
    g.strokeRect(x + 4, y + 4, w - 8, h - 8);
    return g;
  }

  function neonButton(scene, x, y, w, h, label, color, callback) {
    var bg = scene.add.rectangle(0, 0, w, h, color, 1).setStrokeStyle(3, COLORS.white);
    var shade = scene.add.rectangle(3, 4, w - 7, h - 8, COLORS.black, 0.18);
    var labelText = txt(scene, 0, 0, label, 15, '#0d1021');
    var button = scene.add.container(x, y, [bg, shade, labelText]);
    button.setSize(w, h).setInteractive({ useHandCursor: true });
    button.enabled = true;
    button.baseColor = color;
    button.bg = bg;
    button.label = labelText;
    button.on('pointerover', function () {
      if (button.enabled) button.setScale(1.035);
    });
    button.on('pointerout', function () { button.setScale(1); });
    button.on('pointerdown', function () {
      if (!button.enabled) return;
      scene.tweens.add({ targets: button, y: y + 5, duration: 55, yoyo: true });
      callback();
    });
    button.setEnabled = function (enabled) {
      button.enabled = enabled;
      bg.setFillStyle(enabled ? button.baseColor : COLORS.slate, enabled ? 1 : 0.55);
      labelText.setAlpha(enabled ? 1 : 0.55);
      if (!enabled) button.setScale(1);
    };
    return button;
  }

  function loadShared(scene) {
    scene.load.image('floor', '/static/assets/background.png');
    scene.load.spritesheet('characters', '/static/assets/characters.png?v=arcade-oneshots-1', { frameWidth: 48, frameHeight: 48 });
    scene.load.spritesheet('props', '/static/assets/props.png', { frameWidth: 32, frameHeight: 32 });
    scene.load.image('scanlines', '/static/assets/scanlines.png');
    ['click', 'trade', 'win', 'spread', 'rekt'].forEach(function (name) {
      scene.load.audio(name, '/static/assets/' + name + '.wav');
    });
  }

  function makeAnimations(scene) {
    NAMES.forEach(function (name, row) {
      if (!scene.anims.exists('idle-' + name)) {
        scene.anims.create({
          key: 'idle-' + name,
          frames: scene.anims.generateFrameNumbers('characters', { start: row * 4, end: row * 4 + 3 }),
          frameRate: 3 + (row % 2), repeat: -1
        });
      }
    });
    Object.keys(BOT_EMOTION_ROWS).forEach(function (name) {
      Object.keys(BOT_EMOTION_ROWS[name]).forEach(function (emotion) {
        var key = 'emotion-' + name + '-' + emotion;
        var row = BOT_EMOTION_ROWS[name][emotion];
        var timing = BOT_EMOTION_TIMING[emotion];
        if (!scene.anims.exists(key)) {
          scene.anims.create({
            key: key,
            frames: timing.frames.map(function (offset) {
              return { key: 'characters', frame: row * 4 + offset };
            }),
            frameRate: timing.frameRate,
            repeat: 0
          });
        }
      });
    });
    if (!scene.anims.exists('coin-spin')) {
      scene.anims.create({ key: 'coin-spin', frames: scene.anims.generateFrameNumbers('props', { start: 0, end: 3 }), frameRate: 10, repeat: -1 });
      scene.anims.create({ key: 'fish-flop', frames: scene.anims.generateFrameNumbers('props', { start: 8, end: 11 }), frameRate: 9, repeat: -1 });
      scene.anims.create({ key: 'shark-circle', frames: scene.anims.generateFrameNumbers('props', { start: 13, end: 16 }), frameRate: 7, repeat: -1 });
    }
  }

  function unlockAudio(scene) {
    if (!audioUnlocked) {
      audioUnlocked = true;
      scene.sound.mute = false;
      if (scene.sound.context && scene.sound.context.state === 'suspended') scene.sound.context.resume();
    }
  }

  function openTutorial(scene, parentKey) {
    if (scene.scene.isActive('Tutorial')) return;
    if (scene.handleInput) scene.handleInput.style.display = 'none';
    scene.scene.launch('Tutorial', { parentKey: parentKey });
  }

  class Tutorial extends Phaser.Scene {
    constructor() { super('Tutorial'); }

    create(data) {
      this.parentKey = data.parentKey;
      this.scene.pause(this.parentKey);
      this.page = 0;
      this.add.rectangle(W / 2, H / 2, W, H, COLORS.black, 0.88).setInteractive();
      panel(this, 60, 35, 840, 470, COLORS.cyan, 0.98);
      panel(this, 72, 47, 816, 52, COLORS.magenta, 0.72);
      txt(this, 480, 73, 'TRADING PIT FIELD GUIDE', 15, '#f43f9e');
      this.pageLayer = this.add.container(0, 0);
      this.counter = txt(this, 480, 470, '', 8, '#8996b8');
      this.backButton = neonButton(this, 190, 470, 170, 40, '< BACK', COLORS.navy, () => this.step(-1));
      this.nextButton = neonButton(this, 770, 470, 170, 40, 'NEXT >', COLORS.gold, () => this.step(1));
      this.skipText = txt(this, 875, 493, 'ESC / SKIP', 8, '#8996b8');
      this.skipText.setOrigin(1, 0.5).setInteractive({ useHandCursor: true }).on('pointerdown', () => this.close());
      this.input.keyboard.on('keydown-LEFT', () => this.step(-1));
      this.input.keyboard.on('keydown-RIGHT', () => this.step(1));
      this.input.keyboard.on('keydown-SPACE', () => this.step(1));
      this.input.keyboard.on('keydown-ENTER', () => this.step(1));
      this.input.keyboard.on('keydown-ESC', () => this.close());
      this.renderPage();
    }

    addPage(object) {
      this.pageLayer.add(object);
      return object;
    }

    pageText(x, y, value, size, color, origin) {
      return this.addPage(txt(this, x, y, value, size, color, origin));
    }

    pageBox(x, y, width, height, color, alpha) {
      return this.addPage(this.add.rectangle(x, y, width, height, COLORS.black, alpha || 0.72)
        .setStrokeStyle(2, color));
    }

    click() {
      unlockAudio(this);
      this.sound.play('click');
    }

    step(direction) {
      if (direction < 0 && this.page === 0) return;
      if (direction > 0 && this.page === 3) {
        this.click();
        this.close();
        return;
      }
      this.page = Phaser.Math.Clamp(this.page + direction, 0, 3);
      this.click();
      this.renderPage();
    }

    renderPage() {
      this.pageLayer.removeAll(true);
      if (this.page === 0) this.drawLoop();
      else if (this.page === 1) this.drawChartGuide();
      else if (this.page === 2) this.drawScoring();
      else this.drawRivals();
      this.counter.setText('0' + (this.page + 1) + ' / 04');
      this.backButton.setEnabled(this.page > 0);
      this.nextButton.label.setText(this.page === 3 ? 'GOT IT' : 'NEXT >');
    }

    drawLoop() {
      this.pageText(480, 122, '1 // CROSS THE MARKET', 13, '#24d6df');
      this.pageText(480, 151,
        'Choose a side. Every click is a $10,000 taker fill\nat the live price shown on the jumbotron.',
        8, '#f4f1de');
      this.pageBox(275, 229, 260, 68, COLORS.green);
      this.pageBox(685, 229, 260, 68, COLORS.red);
      this.pageText(275, 216, 'B  BUY', 14, '#62e6a7');
      this.pageText(275, 245, 'YOU PAY THE ASK', 8, '#f4f1de');
      this.pageText(685, 216, 'S  SELL', 14, '#ef476f');
      this.pageText(685, 245, 'YOU HIT THE BID', 8, '#f4f1de');
      var arrow = this.addPage(this.add.graphics());
      arrow.lineStyle(3, COLORS.gold, 1).lineBetween(423, 229, 537, 229);
      arrow.fillStyle(COLORS.gold, 1).fillTriangle(532, 220, 548, 229, 532, 238);
      this.pageText(480, 282, 'ORDER FIRES INTO THE LIVE MARKET', 8, '#ffd166');
      this.pageBox(480, 337, 630, 72, COLORS.purple, 0.62);
      this.pageText(480, 326, 'WATCH THE OPEN-BET METER FOR 30 SECONDS', 9, '#f4f1de');
      this.pageText(480, 351, 'MAX 3 OPEN TRADES  //  CENTER TIMER COUNTS 5.0S TO READY', 8, '#8996b8');
      this.pageText(480, 385, 'THE JUMBOTRON SHIFT CLOCK COUNTS DOWN 90 SECONDS', 8, '#ffd166');
      this.pageText(480, 410, 'Mouse works everywhere. B / S trade. M toggles the chart.', 8, '#24d6df');
    }

    drawChartGuide() {
      this.pageText(480, 122, '2 // READ THE JUMBOTRON', 13, '#24d6df');
      this.pageBox(480, 246, 670, 228, COLORS.purple, 0.8);
      var chart = this.addPage(this.add.graphics());
      chart.lineStyle(2, COLORS.cyan, 1).lineBetween(190, 171, 770, 171);
      chart.lineStyle(2, COLORS.magenta, 1).lineBetween(190, 315, 770, 315);
      [[505, 205, COLORS.green], [505, 239, COLORS.gold], [505, 273, COLORS.red]].forEach((line) => {
        chart.lineStyle(1, line[2], 0.9);
        for (var px = line[0]; px < 770; px += 12) chart.lineBetween(px, line[1], px + 6, line[1]);
      });
      [
        [220, 266, 249, 238, 276], [275, 249, 258, 241, 269],
        [330, 258, 224, 215, 267], [385, 224, 237, 218, 246],
        [440, 237, 211, 201, 246], [495, 211, 226, 205, 237],
        [550, 226, 195, 187, 235], [605, 195, 207, 189, 218],
        [660, 207, 181, 174, 216], [715, 181, 198, 176, 209]
      ].forEach((candle) => {
        var color = candle[2] < candle[1] ? COLORS.green : COLORS.red;
        chart.lineStyle(2, color, 1).lineBetween(candle[0], candle[3], candle[0], candle[4]);
        chart.fillStyle(color, 1).fillRect(candle[0] - 5, Math.min(candle[1], candle[2]), 10,
          Math.max(3, Math.abs(candle[2] - candle[1])));
      });
      chart.fillStyle(COLORS.white, 1).fillRect(762, 195, 8, 8);
      this.pageText(205, 157, 'ASK // BUY PRICE', 8, '#24d6df', 0).setOrigin(0, 0.5);
      this.pageText(205, 328, 'BID // SELL PRICE', 8, '#f43f9e', 0).setOrigin(0, 0.5);
      this.pageText(755, 217, '+2', 8, '#62e6a7').setOrigin(1, 0.5);
      this.pageText(755, 251, 'ENTRY', 8, '#ffd166').setOrigin(1, 0.5);
      this.pageText(755, 285, '-2', 8, '#ef476f').setOrigin(1, 0.5);
      this.pageText(480, 377,
        '1S CANDLES = MID  //  GREEN UP  //  RED DOWN\nCYAN RAIL = ASK  //  MAGENTA RAIL = BID',
        8, '#f4f1de');
      this.pageText(480, 411, 'PINNED BET: GOLD ENTRY // GREEN +2 // RED -2', 8, '#ffd166');
      this.pageText(480, 433, 'MARKOUT CURVE: -15S CONTEXT // FILL AT 0 // FINAL AT +30S', 8, '#24d6df');
    }

    drawScoring() {
      this.pageText(480, 118, '3 // SURVIVE THE MARKOUT', 13, '#24d6df');
      this.pageText(480, 146,
        'After 30 seconds, did the mid move in your direction?\nPositive is good for both buys and sells.',
        8, '#f4f1de');
      [
        [245, COLORS.green, 'INFORMED', '>= +2 BP', 'YOU BEAT THE HOUSE'],
        [480, COLORS.gold, 'SPREAD PAID', '-2 < BP < +2', 'THE HOUSE TOOK ITS TOLL'],
        [715, COLORS.red, 'REKT', '<= -2 BP', 'YOU WERE THE FOOD']
      ].forEach((card) => {
        this.pageBox(card[0], 242, 205, 126, card[1], 0.75);
        this.pageText(card[0], 211, card[2], 11, '#' + card[1].toString(16).padStart(6, '0'));
        this.pageText(card[0], 242, card[3], 9, '#f4f1de');
        this.pageText(card[0], 274, card[4], 8, '#8996b8');
      });
      this.pageBox(480, 346, 675, 66, COLORS.purple, 0.66);
      this.pageText(480, 334, 'ON A $10K TRADE: 1 BP = $1', 10, '#ffd166');
      this.pageText(480, 359, '+3.40 BP MEANS +$3.40  //  -4.20 BP MEANS -$4.20', 8, '#f4f1de');
      this.pageText(480, 397, 'BET GAUGE: WHITE MARKER = LIVE BP // CYAN STRIP = TIME', 8, '#f4f1de');
      this.pageText(480, 430,
        'SHIFT RIVALS = AVERAGE 30-SECOND BP ON YOUR TAPE.\nNEXT: MEET THE BOTS AND READ THEIR PLAYBOOKS.',
        8, '#24d6df');
    }

    drawRivals() {
      this.pageText(480, 116, '4 // KNOW YOUR RIVALS', 13, '#24d6df');
      this.pageText(480, 143,
        'All four bots trade throughout your shift. Their +30s markout\nis ranked against yours on the same symbol and time window.',
        8, '#f4f1de');
      var cards = [
        ['maker', 270, 211], ['momentum', 690, 211],
        ['contrarian', 270, 342], ['random', 690, 342]
      ];
      cards.forEach((card, row) => {
        var name = card[0];
        var info = BOT_INFO[name];
        var color = parseInt(info.color.slice(1), 16);
        this.pageBox(card[1], card[2], 370, 108, color, 0.7);
        var sprite = this.addPage(this.add.sprite(card[1] - 140, card[2], 'characters', row * 4)
          .setScale(1.35).play('idle-' + name));
        sprite.setDepth(2);
        this.pageText(card[1] + 25, card[2] - 31, info.title, 9, info.color);
        this.pageText(card[1] + 25, card[2] - 4, info.line1, 8, '#f4f1de');
        this.pageText(card[1] + 25, card[2] + 22, info.line2, 8, '#8996b8');
      });
      this.pageText(480, 416,
        'BOARD: # = RANK  //  AVG BP = EXECUTION QUALITY  //  N = SETTLED FILLS',
        8, '#ffd166');
      this.pageText(480, 440, 'YOUR ROW APPEARS AFTER YOUR FIRST FILL REACHES +30S', 8, '#24d6df');
    }

    close() {
      localStorage.setItem(TUTORIAL_STORE, 'seen');
      var parent = this.game.scene.getScene(this.parentKey);
      this.scene.stop();
      this.scene.resume(this.parentKey);
      if (parent && parent.handleInput) {
        parent.handleInput.style.display = 'block';
        requestAnimationFrame(parent.positionInput);
      }
    }
  }

  class Attract extends Phaser.Scene {
    constructor() { super('Attract'); }

    preload() {
      loadShared(this);
    }

    create() {
      makeAnimations(this);
      this.sound.mute = !audioUnlocked;
      this.add.image(0, 0, 'floor').setOrigin(0).setTint(0x75759a);
      this.add.rectangle(W / 2, H / 2, W, H, COLORS.ink, 0.68);
      panel(this, 108, 46, 744, 446, COLORS.magenta, 0.92);
      panel(this, 125, 63, 710, 84, COLORS.cyan, 0.45);

      txt(this, 484, 89, 'BEAT THE', 20, '#24d6df').setShadow(4, 4, '#080914', 0, true);
      txt(this, 480, 123, 'MARKET MAKERS', 30, '#f43f9e').setShadow(5, 5, '#080914', 0, true);
      txt(this, 480, 177, 'Ninety seconds. One button.', 11, '#ffd166');
      txt(this, 480, 199, "Find out if you're a trader or a snack.", 10, '#f4f1de');
      this.guideText = txt(this, 823, 166, '? FIELD GUIDE', 8, '#24d6df');
      this.guideText.setOrigin(1, 0.5).setInteractive({ useHandCursor: true })
        .on('pointerdown', () => openTutorial(this, 'Attract'));

      this.add.sprite(178, 244, 'characters', 0).setScale(1.5).play('idle-maker');
      this.add.sprite(782, 244, 'characters', 8).setScale(1.5).play('idle-contrarian');
      txt(this, 480, 235, 'ENTER YOUR HANDLE', 9, '#8996b8');

      this.handleInput = document.getElementById('handle-input');
      this.handleInput.style.display = 'block';
      this.handleInput.value = loadState().handle || '';
      this.positionInput = this.positionInput.bind(this);
      this.positionInput();
      requestAnimationFrame(this.positionInput);
      window.addEventListener('resize', this.positionInput);
      if (window.visualViewport) window.visualViewport.addEventListener('resize', this.positionInput);
      this.scale.on(Phaser.Scale.Events.RESIZE, this.positionInput);
      this.add.rectangle(480, 282, 310, 54, COLORS.black, 0.2)
        .setStrokeStyle(2, COLORS.gold).setInteractive({ useHandCursor: true })
        .on('pointerdown', () => this.handleInput.focus());

      this.symbol = loadState().symbol || 'BTC-USD';
      txt(this, 480, 325, 'PICK YOUR POISON', 9, '#8996b8');
      this.symbolButtons = {};
      ['BTC-USD', 'ETH-USD', 'SOL-USD'].forEach((symbol, i) => {
        var x = 300 + i * 180;
        var bg = this.add.rectangle(x, 354, 158, 34, COLORS.navy).setStrokeStyle(2, COLORS.purple)
          .setInteractive({ useHandCursor: true });
        var label = txt(this, x, 354, symbol, 9, '#f4f1de');
        bg.on('pointerdown', () => {
          unlockAudio(this);
          this.sound.play('click');
          this.symbol = symbol;
          this.paintSymbols();
        });
        this.symbolButtons[symbol] = { bg: bg, label: label };
      });
      this.paintSymbols();

      this.errorText = txt(this, 480, 392, '', 8, '#ef476f');
      this.startButton = neonButton(this, 480, 426, 310, 52, 'ENTER THE PIT', COLORS.gold, () => this.startGame());
      txt(this, 480, 469,
        'Every trade starts half a spread down. The house collects it.\nBeat the market or be the exit liquidity.',
        7, '#8996b8');

      this.input.once('pointerdown', () => unlockAudio(this));
      this.input.keyboard.once('keydown', () => unlockAudio(this));
      this.input.keyboard.on('keydown-ENTER', () => this.startGame());
      this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
        this.handleInput.style.display = 'none';
        window.removeEventListener('resize', this.positionInput);
        if (window.visualViewport) window.visualViewport.removeEventListener('resize', this.positionInput);
        this.scale.off(Phaser.Scale.Events.RESIZE, this.positionInput);
      });

      var scan = this.add.tileSprite(0, 0, W, H, 'scanlines').setOrigin(0).setAlpha(0.35).setDepth(90);
      scan.setScrollFactor(0);
      if (!localStorage.getItem(TUTORIAL_STORE)) {
        this.time.delayedCall(180, () => openTutorial(this, 'Attract'));
      }
    }

    positionInput() {
      var canvas = this.game.canvas;
      if (!canvas || !this.handleInput) return;
      var rect = canvas.getBoundingClientRect();
      var host = document.getElementById('game-wrap').getBoundingClientRect();
      var scale = rect.width / W;
      this.handleInput.style.position = 'absolute';
      this.handleInput.style.left = String(rect.left - host.left + rect.width * 0.5 - 145 * scale) + 'px';
      this.handleInput.style.top = String(rect.top - host.top + rect.height * (282 / H) - 21 * scale) + 'px';
      this.handleInput.style.transform = 'scale(' + String(scale) + ')';
    }

    paintSymbols() {
      Object.keys(this.symbolButtons).forEach((symbol) => {
        var active = symbol === this.symbol;
        this.symbolButtons[symbol].bg.setFillStyle(active ? COLORS.magenta : COLORS.navy);
        this.symbolButtons[symbol].bg.setStrokeStyle(2, active ? COLORS.white : COLORS.purple);
      });
    }

    startGame() {
      unlockAudio(this);
      var handle = this.handleInput.value.trim();
      if (!/^[a-zA-Z0-9_]{2,12}$/.test(handle)) {
        this.errorText.setText('2-12 LETTERS / NUMBERS / UNDERSCORE');
        this.cameras.main.shake(100, 0.004);
        return;
      }
      this.sound.play('click');
      var previous = loadState();
      var shiftAge = Date.now() - Number(previous.sessionStarted || 0);
      var continuing = previous.handle === handle && previous.sessionStarted &&
        (shiftAge < SHIFT_DURATION_MS || previous.pending.length > 0);
      var state = continuing ? previous : freshState();
      state.handle = handle;
      state.symbol = this.symbol;
      state.sessionStarted = continuing ? state.sessionStarted : Date.now();
      if (!continuing) {
        state.pending = [];
        state.stats = freshState().stats;
        state.rektStreak = 0;
      }
      saveState(state);
      this.scene.start('Arena', { handle: handle, symbol: this.symbol });
    }
  }

  class Arena extends Phaser.Scene {
    constructor() { super('Arena'); }

    create(data) {
      this.handle = data.handle;
      this.symbol = data.symbol;
      this.state = loadState();
      this.state.pending = this.state.pending.filter((p) => Date.now() - Date.parse(p.fill_ts) < 300000);
      this.pending = this.state.pending;
      this.stats = this.state.stats;
      this.recentResults = this.state.recent;
      this.rektStreak = this.state.rektStreak || 0;
      this.selectedFillTs = this.pending.length ? this.pending[this.pending.length - 1].fill_ts : null;
      this.chartMode = 'market';
      this.settledFocus = null;
      this.lastMarkoutRedraw = 0;
      this.lastMarkoutRefresh = 0;
      this.markoutCurves = new Map();
      this.markoutInflight = new Set();
      this.sessionStarted = this.state.sessionStarted || Date.now();
      this.lastQuote = null;
      this.quoteHistory = [];
      this.rivals = [];
      this.rivalSnapshot = {};
      this.botEmotions = {};
      this.lastBotLine = {};
      this.lastBotChatterAt = 0;
      this.focusedBot = 'maker';
      this.tapeItems = [];
      this.cooldownMs = DEFAULT_COOLDOWN_MS;
      this.cooldownUntil = 0;
      this.placing = false;
      this.connected = false;
      this.sessionOver = false;
      this.shiftOverGroup = null;
      this.shiftOverDim = null;
      this.speech = null;
      this.socket = null;
      this.reconnectTimer = null;
      this.skipShutdownPersist = false;
      this.lastTaunt = {};
      this.displayedPnl = Number(this.stats.pnl) || 0;

      this.add.image(0, 0, 'floor').setOrigin(0);
      this.drawChrome();
      this.makeActors();
      this.makePendingMeters();
      this.makeControls();
      this.makeOverlays();
      this.drawScore(this.displayedPnl);
      this.connectStream();
      this.loadConfig();

      this.keys = this.input.keyboard.addKeys('B,S,M');
      this.keys.B.on('down', () => this.fireTrade('buy'));
      this.keys.S.on('down', () => this.fireTrade('sell'));
      this.keys.M.on('down', () => this.setChartMode(this.chartMode === 'market' ? 'markout' : 'market', true));
      this.input.once('pointerdown', () => unlockAudio(this));
      this.input.keyboard.once('keydown', () => unlockAudio(this));

      this.trashTimer = this.time.addEvent({
        delay: 11000, loop: true, callback: () => {
          if (this.speech || this.sessionOver) return;
          var expressive = Object.keys(this.botEmotions).filter((name) => this.botEmotions[name] !== 'idle');
          if (!expressive.length) return;
          var name = Phaser.Utils.Array.GetRandom(expressive);
          var kind = this.botEmotions[name] === 'happy' ? 'profit'
            : this.botEmotions[name] === 'sad' ? 'loss'
              : this.botEmotions[name] === 'worried' ? 'playerUp' : 'playerDown';
          this.setBotEmotion(name, this.botEmotions[name], 0, true);
          this.speechBubble(name, this.botReactionLine(name, kind));
        }
      });
      this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.cleanup());
    }

    drawChrome() {
      panel(this, 7, 43, 187, 165, COLORS.magenta, 0.84);
      panel(this, 202, 43, 536, 204, COLORS.cyan, 0.92);
      panel(this, 746, 43, 207, 204, COLORS.gold, 0.9);
      panel(this, 205, 278, 530, 100, COLORS.purple, 0.82);
      panel(this, 197, 458, 566, 78, COLORS.magenta, 0.78);

      this.add.rectangle(480, 20, 948, 30, COLORS.black, 0.94).setStrokeStyle(2, COLORS.purple);
      this.ticker = txt(this, 952, 20, 'WAITING FOR THE TAPE...', 8, '#ffd166', 0);
      this.ticker.setOrigin(0, 0.5);
      this.add.rectangle(96, 20, 178, 24, COLORS.black, 1).setDepth(2);
      this.add.rectangle(910, 20, 82, 24, COLORS.black, 1).setDepth(2);
      txt(this, 470, 55, this.symbol + ' // LIVE MID', 8, '#8996b8');
      this.priceText = txt(this, 470, 80, '---', 16, '#f4f1de');
      this.spreadText = txt(this, 470, 99, 'BID ---  //  ASK ---', 7, '#8996b8');
      this.chart = this.add.graphics();
      this.chart.setDepth(4);
      this.chartBetText = txt(this, 470, 237, '1S MID CANDLES // NO OPEN BET', 8, '#8996b8').setDepth(5);
      this.marketTab = this.add.rectangle(247, 57, 70, 22, COLORS.cyan, 1)
        .setStrokeStyle(2, COLORS.cyan).setDepth(5).setInteractive({ useHandCursor: true });
      this.marketTabText = txt(this, 247, 57, 'MARKET', 8, '#0d1021').setDepth(6);
      this.markoutTab = this.add.rectangle(330, 57, 86, 22, COLORS.black, 0.86)
        .setStrokeStyle(1, COLORS.purple).setDepth(5).setInteractive({ useHandCursor: true });
      this.markoutTabText = txt(this, 330, 57, 'MARKOUT', 8, '#8996b8').setDepth(6);
      this.marketTab.on('pointerdown', () => this.setChartMode('market', true));
      this.markoutTab.on('pointerdown', () => this.setChartMode('markout', true));
      this.markoutLabels = [
        txt(this, 230, 159, '+2', 8, '#62e6a7').setDepth(5),
        txt(this, 230, 179, '-2', 8, '#ef476f').setDepth(5),
        txt(this, 246, 223, '-15S', 8, '#8996b8').setDepth(5),
        txt(this, 398, 223, 'FILL', 8, '#ffd166').setDepth(5),
        txt(this, 704, 223, '30S', 8, '#8996b8').setDepth(5)
      ];
      this.markoutLabels.forEach((label) => label.setVisible(false));
      txt(this, 100, 57, 'YOUR P&L', 8, '#8996b8');
      this.scoreText = txt(this, 100, 87, '$+0.00', 17, '#62e6a7');
      this.averageText = txt(this, 100, 119, 'AVG +0.00 BP', 8, '#f4f1de');
      this.tradeCountText = txt(this, 100, 143, '0 SETTLED', 7, '#8996b8');
      txt(this, 100, 163, 'LAST FILLS', 8, '#8996b8');
      this.recentWidgets = [0, 1, 2].map((i) => {
        var x = 42 + i * 58;
        var bg = this.add.rectangle(x, 188, 52, 25, COLORS.black, 0.78).setStrokeStyle(1, COLORS.purple);
        var label = txt(this, x, 188, '---', 8, '#8996b8');
        return { bg: bg, label: label };
      });
      txt(this, 850, 56, 'SHIFT RIVALS', 8, '#ffd166');
      txt(this, 850, 69, 'SAME SHIFT // AVG +30S BP', 5, '#8996b8');
      txt(this, 757, 82, '# RIVAL      AVG BP  N', 5, '#8996b8', 0).setOrigin(0, 0.5);
      this.rivalTexts = [0, 1, 2, 3, 4].map((i) =>
        txt(this, 757, 97 + i * 17, '-- WAITING FOR +30S --', 5, '#8996b8', 0).setOrigin(0, 0.5)
      );
      this.rivalSummaryText = txt(this, 850, 181, 'YOU: FIRST RESULT AT +30S', 5, '#24d6df');
      this.add.rectangle(850, 190, 184, 1, COLORS.purple, 0.85);
      this.botInfoTitle = txt(this, 850, 199, '', 6, '#ffd166');
      this.botInfoLine1 = txt(this, 850, 212, '', 5, '#f4f1de');
      this.botInfoLine2 = txt(this, 850, 225, '', 5, '#8996b8');
      this.botInfoHint = txt(this, 850, 239, 'HOVER / CLICK A BOT', 5, '#24d6df');
      this.offlineText = txt(this, 470, 261, 'WAITING FOR MARKET', 10, '#ef476f');
      this.offlineText.setAlpha(0.95);
      this.shiftBox = this.add.rectangle(672, 78, 116, 58, COLORS.black, 0.94)
        .setStrokeStyle(2, COLORS.cyan).setDepth(5);
      this.shiftLabel = txt(this, 672, 61, 'SHIFT LEFT', 8, '#8996b8').setDepth(6);
      this.timerText = txt(this, 672, 81, '01:30', 12, '#24d6df').setDepth(6);
      this.shiftTrack = this.add.rectangle(620, 100, 104, 4, COLORS.navy, 1)
        .setOrigin(0, 0.5).setDepth(6);
      this.shiftFill = this.add.rectangle(620, 100, 104, 4, COLORS.cyan, 1)
        .setOrigin(0, 0.5).setDepth(7);
      txt(this, 15, 20, 'QDB // TRADING PIT', 8, '#f43f9e', 0).setOrigin(0, 0.5).setDepth(3);
    }

    makeActors() {
      var defs = [
        ['maker', 103, 273, '#ffd166'],
        ['momentum', 856, 273, '#62e6a7'],
        ['contrarian', 103, 394, '#f4f1de'],
        ['random', 856, 394, '#f43f9e']
      ];
      this.actors = {};
      this.botPlates = {};
      defs.forEach((d, row) => {
        var sprite = this.add.sprite(d[1], d[2], 'characters', row * 4).setScale(1.55)
          .play('idle-' + d[0]).setInteractive({ useHandCursor: true });
        sprite.setDepth(6);
        sprite.homeX = d[1];
        sprite.homeY = d[2];
        sprite.homeScale = 1.55;
        sprite.emotionLockUntil = 0;
        this.actors[d[0]] = sprite;
        this.botEmotions[d[0]] = 'idle';
        var plate = this.add.rectangle(d[1], d[2] + 47, 114, 19, COLORS.black, 0.88)
          .setStrokeStyle(2, row % 2 ? COLORS.cyan : COLORS.magenta).setDepth(7)
          .setInteractive({ useHandCursor: true });
        plate.baseStroke = row % 2 ? COLORS.cyan : COLORS.magenta;
        this.botPlates[d[0]] = plate;
        txt(this, d[1], d[2] + 47, d[0].toUpperCase(), 7, d[3]).setDepth(8);
        plate.setAlpha(0.96);
        var inspect = () => this.showBotInfo(d[0]);
        sprite.on('pointerover', inspect).on('pointerdown', () => {
          unlockAudio(this); this.sound.play('click'); inspect();
        });
        plate.on('pointerover', inspect).on('pointerdown', () => {
          unlockAudio(this); this.sound.play('click'); inspect();
        });
      });
      this.player = this.add.sprite(480, 421, 'characters', 16).setScale(1.65).play('idle-player').setDepth(6);
      this.add.rectangle(480, 448, 178, 21, COLORS.black, 0.9).setStrokeStyle(2, COLORS.gold).setDepth(7);
      txt(this, 480, 448, '@' + this.handle, 8, '#ffd166').setDepth(8);
      this.chips = this.add.sprite(141, 294, 'props', 20).setScale(1.1).setDepth(9);
      this.showBotInfo('maker');
    }

    showBotInfo(name) {
      var info = BOT_INFO[name];
      if (!info) return;
      this.focusedBot = name;
      this.botInfoTitle.setText(info.title).setColor(info.color);
      this.botInfoLine1.setText(info.line1);
      this.botInfoLine2.setText(info.line2);
      var live = this.rivals.find((row) => row.id === name);
      var emotion = String(this.botEmotions[name] || 'idle').toUpperCase();
      if (live && live.pnl_usd !== null && live.pnl_usd !== undefined) {
        var pnl = Number(live.pnl_usd);
        this.botInfoHint.setText('SHIFT ' + (pnl >= 0 ? '$+' : '$') + pnl.toFixed(2) + ' // ' + emotion)
          .setColor(pnl >= 0 ? '#62e6a7' : '#ef476f');
      } else {
        this.botInfoHint.setText('WAITING FOR +30S RESULT').setColor('#24d6df');
      }
      Object.keys(this.botPlates || {}).forEach((bot) => {
        var selected = bot === name;
        this.botPlates[bot].setStrokeStyle(
          selected ? 3 : 2, selected ? COLORS.gold : this.botPlates[bot].baseStroke
        );
      });
    }

    setBotEmotion(name, state, holdMs, replay) {
      var actor = this.actors[name];
      if (!actor || (state !== 'idle' && BOT_EMOTION_ROWS[name][state] === undefined)) return;
      if (holdMs) actor.emotionLockUntil = Date.now() + holdMs;
      if (this.botEmotions[name] === state && !replay) return;
      this.tweens.killTweensOf(actor);
      actor.setPosition(actor.homeX, actor.homeY).setScale(actor.homeScale).setAngle(0).setAlpha(1);
      this.botEmotions[name] = state;
      if (state === 'idle') {
        actor.play('idle-' + name, true);
        return;
      }
      actor.play('emotion-' + name + '-' + state, true);
    }

    botReactionLine(name, kind) {
      var choices = BOT_REACTIONS[name][kind];
      var key = name + ':' + kind;
      var pick;
      do { pick = Phaser.Utils.Array.GetRandom(choices); }
      while (pick === this.lastBotLine[key] && choices.length > 1);
      this.lastBotLine[key] = pick;
      return pick;
    }

    standingEmotion(row, player) {
      if (!row || row.avg_bps === null || row.avg_bps === undefined) return 'idle';
      if (player && player.avg_bps !== null && player.avg_bps !== undefined) {
        var gap = Number(row.avg_bps) - Number(player.avg_bps);
        if (gap >= 1) return 'taunt';
        if (gap <= -1) return 'worried';
      }
      var money = row.pnl_usd === null || row.pnl_usd === undefined
        ? Number(row.avg_bps) : Number(row.pnl_usd);
      if (money > 0.05) return 'happy';
      if (money < -0.05) return 'sad';
      return 'idle';
    }

    refreshBotEmotions(previous, suppressChatter) {
      var now = Date.now();
      var player = this.rivals.find((row) => row.id === 'you');
      var changes = [];
      NAMES.slice(0, 4).forEach((name) => {
        var actor = this.actors[name];
        var row = this.rivals.find((candidate) => candidate.id === name);
        var old = previous[name];
        var changed = old && row && old.pnl_usd !== null && old.pnl_usd !== undefined &&
          row.pnl_usd !== null && row.pnl_usd !== undefined;
        var delta = changed ? Number(row.pnl_usd) - Number(old.pnl_usd) : 0;
        if (changed && Math.abs(delta) >= 0.05) {
          this.setBotEmotion(name, delta > 0 ? 'happy' : 'sad', 3200, true);
          changes.push({ name: name, delta: delta });
        } else if (!actor.emotionLockUntil || actor.emotionLockUntil <= now) {
          this.setBotEmotion(name, this.standingEmotion(row, player));
        }
      });
      if (!suppressChatter && !this.speech && now - this.lastBotChatterAt >= 6500 && changes.length) {
        changes.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
        var loudest = changes[0];
        if (Math.abs(loudest.delta) >= 0.75) {
          this.lastBotChatterAt = now;
          this.speechBubble(
            loudest.name,
            this.botReactionLine(loudest.name, loudest.delta > 0 ? 'profit' : 'loss')
          );
        }
      }
    }

    reactToPlayer(grade) {
      var rankedBots = this.rivals.filter((row) =>
        row.id !== 'you' && row.avg_bps !== null && row.avg_bps !== undefined
      ).sort((a, b) => Number(a.rank || 99) - Number(b.rank || 99));
      var name = grade === 'spread' ? 'maker'
        : rankedBots.length ? rankedBots[0].id
          : grade === 'informed' ? 'contrarian' : 'maker';
      var playerUp = grade === 'informed';
      this.setBotEmotion(name, playerUp ? 'worried' : 'taunt', 4300, true);
      this.lastBotChatterAt = Date.now();
      this.speechBubble(name, this.botReactionLine(name, playerUp ? 'playerUp' : 'playerDown'));
    }

    makePendingMeters() {
      txt(this, 218, 288, 'OPEN BETS', 8, '#8996b8', 0).setOrigin(0, 0.5);
      txt(this, 368, 288, 'REKT', 8, '#ef476f');
      txt(this, 440, 288, 'SPREAD', 8, '#ffd166');
      txt(this, 520, 288, 'INFORMED', 8, '#62e6a7');
      txt(this, 722, 288, 'CLICK TO PIN', 8, '#8996b8').setOrigin(1, 0.5);
      this.pendingWidgets = [0, 1, 2].map((i) => {
        var y = 307 + i * 25;
        var bg = this.add.rectangle(470, y, 510, 22, COLORS.black, 0.86)
          .setStrokeStyle(1, COLORS.purple).setInteractive({ useHandCursor: true });
        var time = this.add.rectangle(216, y - 9, 508, 2, COLORS.cyan, 0.85).setOrigin(0, 0.5);
        var gauge = this.add.graphics();
        gauge.fillStyle(COLORS.red, 0.25).fillRect(320, y - 6, 96, 12);
        gauge.fillStyle(COLORS.gold, 0.25).fillRect(416, y - 6, 48, 12);
        gauge.fillStyle(COLORS.green, 0.25).fillRect(464, y - 6, 96, 12);
        gauge.lineStyle(1, COLORS.red, 0.9).lineBetween(416, y - 7, 416, y + 7);
        gauge.lineStyle(1, COLORS.white, 0.45).lineBetween(440, y - 7, 440, y + 7);
        gauge.lineStyle(1, COLORS.green, 0.9).lineBetween(464, y - 7, 464, y + 7);
        var marker = this.add.rectangle(440, y, 3, 16, COLORS.white).setVisible(false);
        var selector = txt(this, 220, y, ' ', 8, '#ffd166');
        var side = txt(this, 230, y, 'SLOT ' + (i + 1), 8, '#8996b8', 0).setOrigin(0, 0.5);
        var value = txt(this, 716, y, 'READY', 8, '#8996b8').setOrigin(1, 0.5);
        bg.on('pointerdown', () => {
          var trade = this.pending[i];
          if (!trade) return;
          unlockAudio(this);
          this.sound.play('click');
          this.selectedFillTs = trade.fill_ts;
          this.settledFocus = null;
          this.updatePending();
          if (this.chartMode === 'markout') this.fetchMarkoutCurve(trade, true);
          this.drawChart();
        });
        return { bg: bg, time: time, gauge: gauge, marker: marker, selector: selector, side: side, value: value };
      });
    }

    makeControls() {
      this.buyButton = neonButton(this, 325, 496, 222, 57, 'B  BUY $10K', COLORS.green, () => this.fireTrade('buy'));
      this.sellButton = neonButton(this, 635, 496, 222, 57, 'S  SELL $10K', COLORS.red, () => this.fireTrade('sell'));
      this.buyButton.setDepth(12);
      this.sellButton.setDepth(12);

      this.cooldownBox = this.add.rectangle(480, 496, 74, 57, COLORS.black, 0.96)
        .setStrokeStyle(2, COLORS.green).setDepth(12);
      this.cooldownLabel = txt(this, 480, 480, 'NEXT BET', 8, '#8996b8').setDepth(13);
      this.cooldownText = txt(this, 480, 499, 'READY', 9, '#62e6a7').setDepth(13);
      this.cooldownTrack = this.add.rectangle(449, 516, 62, 4, COLORS.navy, 1)
        .setOrigin(0, 0.5).setDepth(13);
      this.cooldownFill = this.add.rectangle(449, 516, 62, 4, COLORS.green, 1)
        .setOrigin(0, 0.5).setDepth(14);

      this.muteText = txt(this, 943, 20, audioUnlocked ? 'SFX ON' : 'SFX OFF', 7, '#8996b8');
      this.muteText.setOrigin(1, 0.5).setDepth(3).setInteractive({ useHandCursor: true }).on('pointerdown', () => {
        if (!audioUnlocked) {
          unlockAudio(this);
        } else {
          this.sound.mute = !this.sound.mute;
        }
        this.muteText.setText(this.sound.mute ? 'SFX OFF' : 'SFX ON');
      });
      this.researchText = txt(this, 947, 526, 'RESEARCH DESK >', 7, '#24d6df');
      this.researchText.setOrigin(1, 0.5).setInteractive({ useHandCursor: true });
      this.researchText.on('pointerover', () => this.researchText.setColor('#ffd166'));
      this.researchText.on('pointerout', () => this.researchText.setColor('#24d6df'));
      this.guideText = txt(this, 15, 526, '? FIELD GUIDE', 8, '#24d6df', 0);
      this.guideText.setOrigin(0, 0.5).setInteractive({ useHandCursor: true })
        .on('pointerdown', () => openTutorial(this, 'Arena'));
    }

    makeOverlays() {
      this.redFlash = this.add.rectangle(W / 2, H / 2, W, H, COLORS.red, 0).setDepth(70);
      this.scanlines = this.add.tileSprite(0, 0, W, H, 'scanlines').setOrigin(0).setAlpha(0.28).setDepth(90);
      var vignette = this.add.graphics().setDepth(89);
      for (var i = 0; i < 5; i += 1) {
        vignette.lineStyle(12, COLORS.black, 0.10 + i * 0.035);
        vignette.strokeRect(i * 6, i * 6, W - i * 12, H - i * 12);
      }
    }

    async loadConfig() {
      try {
        var response = await fetch('/api/config');
        var config = await response.json();
        var configuredCooldown = Number(config.trade_cooldown_seconds) * 1000;
        if (Number.isFinite(configuredCooldown) && configuredCooldown > 0) {
          this.cooldownMs = configuredCooldown;
        }
        this.researchText.on('pointerdown', () => {
          var researchUrl = new URL(config.research_desk_url, window.location.href);
          researchUrl.searchParams.set('player', this.handle);
          researchUrl.searchParams.set('symbol', this.symbol);
          researchUrl.searchParams.set('since', String(this.sessionStarted));
          window.open(researchUrl.toString(), '_blank', 'noopener');
        });
      } catch (_) {
        this.researchText.setAlpha(0.5);
      }
    }

    connectStream() {
      var protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var url = protocol + '//' + location.host + '/api/stream?symbol=' +
        encodeURIComponent(this.symbol) + '&handle=' + encodeURIComponent(this.handle) +
        '&since=' + encodeURIComponent(String(this.sessionStarted));
      this.socket = new WebSocket(url);
      this.socket.onopen = () => { this.connected = true; };
      this.socket.onmessage = (event) => {
        var message;
        try { message = JSON.parse(event.data); } catch (_) { return; }
        if (message.type === 'quote_history') this.onQuoteHistory(message.quotes || []);
        else if (message.type === 'quote') this.onQuote(message);
        else if (message.type === 'tape') this.onTape(message);
        else if (message.type === 'rivals') this.onRivals(message.rows || []);
        else if (message.type === 'settlement') this.onSettlement(message);
      };
      this.socket.onclose = () => {
        this.connected = false;
        if (this.scene.isActive() || this.scene.isPaused()) {
          this.reconnectTimer = setTimeout(() => this.connectStream(), 1200);
        }
      };
      this.socket.onerror = function () {};
    }

    trimQuoteHistory() {
      var cutoff = Date.now() - 90000;
      while (this.quoteHistory.length &&
             (this.quoteHistory.length > 1200 || this.quoteHistory[0].ts < cutoff)) {
        this.quoteHistory.shift();
      }
    }

    onQuoteHistory(quotes) {
      var merged = this.quoteHistory.concat(quotes.map((quote) => ({
        mid: Number(quote.mid), bid: Number(quote.bid), ask: Number(quote.ask),
        ts: Date.parse(quote.ts) || Date.now()
      }))).filter((quote) => Number.isFinite(quote.mid));
      merged.sort((a, b) => a.ts - b.ts);
      this.quoteHistory = merged.filter((quote, i) => i === 0 || quote.ts !== merged[i - 1].ts);
      this.trimQuoteHistory();
      this.drawChart();
    }

    onQuote(quote) {
      this.lastQuote = quote;
      this.quoteHistory.push({
        mid: Number(quote.mid), bid: Number(quote.bid), ask: Number(quote.ask),
        ts: Date.parse(quote.ts) || Date.now()
      });
      this.trimQuoteHistory();
      this.priceText.setText(Number(quote.mid).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
      this.spreadText.setText('BID ' + Number(quote.bid).toFixed(2) + '  //  ASK ' + Number(quote.ask).toFixed(2));
      this.drawChart();
    }

    selectedTrade() {
      var selected = this.pending.find((trade) => trade.fill_ts === this.selectedFillTs);
      if (!selected && this.pending.length) {
        selected = this.pending[this.pending.length - 1];
        this.selectedFillTs = selected.fill_ts;
      }
      return selected || null;
    }

    setChartMode(mode, audible) {
      if (mode !== 'market' && mode !== 'markout') return;
      if (audible) {
        unlockAudio(this);
        this.sound.play('click');
      }
      this.chartMode = mode;
      this.updateChartTabs();
      if (mode === 'markout') {
        var focus = this.markoutFocusTrade();
        if (focus) this.fetchMarkoutCurve(focus.trade, true);
      }
      this.drawChart();
    }

    updateChartTabs() {
      var marketActive = this.chartMode === 'market';
      this.marketTab.setFillStyle(marketActive ? COLORS.cyan : COLORS.black, marketActive ? 1 : 0.86)
        .setStrokeStyle(marketActive ? 2 : 1, marketActive ? COLORS.cyan : COLORS.purple);
      this.marketTabText.setColor(marketActive ? '#0d1021' : '#8996b8');
      this.markoutTab.setFillStyle(marketActive ? COLORS.black : COLORS.gold, marketActive ? 0.86 : 1)
        .setStrokeStyle(marketActive ? 1 : 2, marketActive ? COLORS.purple : COLORS.gold);
      this.markoutTabText.setColor(marketActive ? '#8996b8' : '#0d1021');
      this.markoutLabels.forEach((label) => label.setVisible(!marketActive));
    }

    markoutForMid(trade, mid) {
      if (!trade || !Number.isFinite(Number(mid))) return 0;
      return trade.side === 'buy'
        ? (Number(mid) - trade.price) / trade.price * 10000
        : (trade.price - Number(mid)) / trade.price * 10000;
    }

    liveMarkout(trade) {
      if (!trade || !this.lastQuote || trade.symbol !== this.symbol) return 0;
      return this.markoutForMid(trade, this.lastQuote.mid);
    }

    async fetchMarkoutCurve(trade, force) {
      if (!trade) return;
      var key = trade.fill_ts;
      var cached = this.markoutCurves.get(key);
      if (!force && cached && Date.now() - cached.fetchedAt < 900) return;
      if (this.markoutInflight.has(key)) return;
      this.markoutInflight.add(key);
      try {
        var url = new URL('/api/markout', window.location.href);
        url.searchParams.set('fill_ts', trade.fill_ts);
        url.searchParams.set('symbol', trade.symbol);
        url.searchParams.set('side', trade.side);
        url.searchParams.set('handle', this.handle);
        var response = await fetch(url);
        if (!response.ok) return;
        var payload = await response.json();
        var points = (payload.points || []).map((point) => ({
          seconds: Number(point.seconds), mid: Number(point.mid), bps: Number(point.bps)
        })).filter((point) => Number.isFinite(point.seconds) && Number.isFinite(point.bps));
        this.markoutCurves.set(key, {
          points: points,
          ageSeconds: Number(payload.age_seconds),
          settled: Boolean(payload.settled),
          fetchedAt: Date.now()
        });
        if (this.sys.isActive() || this.sys.isPaused()) this.drawChart();
      } catch (_) {
        // The live market view remains usable while the analytical query retries.
      } finally {
        this.markoutInflight.delete(key);
      }
    }

    drawChart() {
      this.updateChartTabs();
      if (this.chartMode === 'markout') this.drawMarkoutChart();
      else this.drawMarketChart();
    }

    drawMarketChart() {
      var h = this.quoteHistory;
      if (!h.length) return;
      var x = 218, y = 113, w = 504, height = 118;
      var candles = [];
      h.forEach((quote) => {
        var second = Math.floor(quote.ts / 1000);
        var candle = candles[candles.length - 1];
        if (!candle || candle.second !== second) {
          candles.push({ second: second, open: quote.mid, high: quote.mid, low: quote.mid, close: quote.mid });
        } else {
          candle.high = Math.max(candle.high, quote.mid);
          candle.low = Math.min(candle.low, quote.mid);
          candle.close = quote.mid;
        }
      });
      candles = candles.slice(-42);
      var selected = this.selectedTrade();
      var values = [];
      candles.forEach((candle) => values.push(candle.high, candle.low));
      var latest = h[h.length - 1];
      values.push(latest.bid, latest.ask, latest.mid);
      var informedPrice, rektPrice;
      if (selected) {
        var direction = selected.side === 'buy' ? 1 : -1;
        informedPrice = selected.price * (1 + direction * 2 / 10000);
        rektPrice = selected.price * (1 - direction * 2 / 10000);
        values.push(selected.price, informedPrice, rektPrice);
      }
      var lo = Math.min.apply(Math, values);
      var hi = Math.max.apply(Math, values);
      var pad = Math.max((hi - lo) * 0.12, latest.mid * 0.00002);
      lo -= pad; hi += pad;
      var mapY = (v) => y + height - ((v - lo) / (hi - lo || 1)) * height;
      this.chart.clear();
      this.chart.fillStyle(COLORS.black, 0.7).fillRect(x, y, w, height);
      this.chart.lineStyle(1, COLORS.purple, 0.45);
      for (var grid = 1; grid < 4; grid += 1) this.chart.lineBetween(x, y + grid * height / 4, x + w, y + grid * height / 4);

      var dashed = (price, color, offset) => {
        var py = mapY(price);
        this.chart.lineStyle(1, color, 0.82);
        for (var px = x + (offset || 0); px < x + w; px += 12) {
          this.chart.lineBetween(px, py, Math.min(px + 6, x + w), py);
        }
      };
      if (selected) {
        dashed(informedPrice, COLORS.green, 0);
        dashed(selected.price, COLORS.gold, 4);
        dashed(rektPrice, COLORS.red, 8);
      }

      this.chart.lineStyle(2, COLORS.cyan, 0.75).lineBetween(x, mapY(latest.ask), x + w, mapY(latest.ask));
      this.chart.lineStyle(2, COLORS.magenta, 0.75).lineBetween(x, mapY(latest.bid), x + w, mapY(latest.bid));

      var step = w / Math.max(1, candles.length);
      var bodyWidth = Phaser.Math.Clamp(Math.floor(step * 0.55), 3, 8);
      candles.forEach((candle, i) => {
        var px = x + i * step + step * 0.5;
        var rising = candle.close >= candle.open;
        var color = rising ? COLORS.green : COLORS.red;
        var top = mapY(Math.max(candle.open, candle.close));
        var bottom = mapY(Math.min(candle.open, candle.close));
        this.chart.lineStyle(1, color, 1).lineBetween(px, mapY(candle.high), px, mapY(candle.low));
        this.chart.fillStyle(color, 1).fillRect(px - bodyWidth / 2, top, bodyWidth, Math.max(2, bottom - top));
      });
      var currentY = mapY(latest.mid);
      this.chart.fillStyle(COLORS.white, 1).fillRect(x + w - 5, currentY - 3, 7, 7);

      if (selected) {
        var index = this.pending.indexOf(selected) + 1;
        var bps = this.liveMarkout(selected);
        var zone = bps >= 2 ? 'INFORMED ZONE' : bps <= -2 ? 'REKT ZONE' : (2 - bps).toFixed(2) + ' BP TO INFORMED';
        this.chartBetText.setText(
          (selected.side === 'buy' ? 'B' : 'S') + index + ' ENTRY ' + selected.price.toFixed(2) +
          ' // LIVE ' + (bps >= 0 ? '+' : '') + bps.toFixed(2) + ' BP / ' +
          (bps >= 0 ? '+$' : '-$') + Math.abs(bps).toFixed(2) + ' // ' + zone
        ).setColor(bps >= 2 ? '#62e6a7' : bps <= -2 ? '#ef476f' : '#ffd166');
      } else {
        this.chartBetText.setText('1S MID CANDLES // CLICK AN OPEN BET TO PIN ITS LEVELS').setColor('#8996b8');
      }
    }

    markoutFocusTrade() {
      var selected = this.selectedTrade();
      if (selected) return { trade: selected, final: false, bps: null, grade: null };
      return this.settledFocus;
    }

    drawMarkoutChart() {
      var x = 218, y = 113, w = 504, height = 118;
      var plotX = x + 22, plotY = y + 6, plotW = w - 30, plotH = height - 18;
      var mapX = (seconds) => plotX + (Phaser.Math.Clamp(seconds, -15, 30) + 15) / 45 * plotW;
      var mapY = (bps) => plotY + (10 - Phaser.Math.Clamp(bps, -10, 10)) / 20 * plotH;
      this.chart.clear();
      this.chart.fillStyle(COLORS.black, 0.78).fillRect(x, y, w, height);
      this.chart.fillStyle(COLORS.green, 0.12).fillRect(plotX, plotY, plotW, mapY(2) - plotY);
      this.chart.fillStyle(COLORS.gold, 0.11).fillRect(plotX, mapY(2), plotW, mapY(-2) - mapY(2));
      this.chart.fillStyle(COLORS.red, 0.12).fillRect(plotX, mapY(-2), plotW, plotY + plotH - mapY(-2));

      [-15, 0, 15, 30].forEach((seconds) => {
        var px = mapX(seconds);
        this.chart.lineStyle(1, COLORS.purple, 0.45).lineBetween(px, plotY, px, plotY + plotH);
      });
      var fillX = mapX(0);
      this.chart.lineStyle(1, COLORS.gold, 0.95);
      for (var fillDashY = plotY; fillDashY < plotY + plotH; fillDashY += 8) {
        this.chart.lineBetween(fillX, fillDashY, fillX, Math.min(fillDashY + 4, plotY + plotH));
      }
      this.chart.lineStyle(1, COLORS.green, 0.9).lineBetween(plotX, mapY(2), plotX + plotW, mapY(2));
      this.chart.lineStyle(1, COLORS.white, 0.36).lineBetween(plotX, mapY(0), plotX + plotW, mapY(0));
      this.chart.lineStyle(1, COLORS.red, 0.9).lineBetween(plotX, mapY(-2), plotX + plotW, mapY(-2));

      var focus = this.markoutFocusTrade();
      if (!focus) {
        this.chartBetText.setText('MARKOUT CURVE // SELECT AN OPEN BET').setColor('#8996b8');
        return;
      }
      var trade = focus.trade;
      var fillMs = Date.parse(trade.fill_ts);
      var elapsed = focus.final ? 30 : Phaser.Math.Clamp((Date.now() - fillMs) / 1000, 0, 30);
      var curve = this.markoutCurves.get(trade.fill_ts);
      var points = curve ? curve.points.slice() : [];
      if (focus.final && (!points.length || points[points.length - 1].seconds < 29.95)) {
        points = points.filter((point) => point.seconds < 29.95);
        points.push({ seconds: 30, bps: Number(focus.bps) });
      }

      var cursorX = mapX(elapsed);
      if (!focus.final && cursorX < plotX + plotW) {
        this.chart.fillStyle(COLORS.black, 0.34).fillRect(cursorX, plotY, plotX + plotW - cursorX, plotH);
      }
      this.chart.lineStyle(1, focus.final ? COLORS.gold : COLORS.cyan, 0.9);
      for (var dashY = plotY; dashY < plotY + plotH; dashY += 8) {
        this.chart.lineBetween(cursorX, dashY, cursorX, Math.min(dashY + 4, plotY + plotH));
      }

      if (!points.length) {
        this.chartBetText.setText('QUERYING QUESTDB HORIZON JOIN...').setColor('#24d6df');
        return;
      }

      if (points.length) {
        this.chart.lineStyle(2, COLORS.cyan, 1).beginPath();
        points.forEach((point, i) => {
          var px = mapX(point.seconds);
          var py = mapY(point.bps);
          if (i === 0) this.chart.moveTo(px, py); else this.chart.lineTo(px, py);
        });
        this.chart.strokePath();
      }

      var displayBps = focus.final
        ? Number(focus.bps)
        : points.length ? points[points.length - 1].bps : this.liveMarkout(trade);
      var pointColor = displayBps >= 2 ? COLORS.green : displayBps <= -2 ? COLORS.red : COLORS.gold;
      var pointX = points.length ? mapX(points[points.length - 1].seconds) : cursorX;
      this.chart.fillStyle(pointColor, 1).fillCircle(pointX, mapY(displayBps), 4);
      var index = this.pending.indexOf(trade) + 1;
      var betName = trade.side === 'buy' ? 'B' : 'S';
      if (index > 0) betName += index;
      var dollars = (displayBps >= 0 ? '+$' : '-$') + Math.abs(displayBps).toFixed(2);
      var outcome = displayBps >= 2 ? 'INFORMED' : displayBps <= -2 ? 'REKT' : 'SPREAD';
      var timing = focus.final
        ? outcome + ' FINAL @30S'
        : elapsed >= 30 ? 'GRADING @30S' : (30 - elapsed).toFixed(1) + 'S LEFT // ' + outcome;
      var sampledAt = points[points.length - 1].seconds;
      this.chartBetText.setText(
        betName + (focus.final ? ' FINAL ' : ' LIVE ') +
        (displayBps >= 0 ? '+' : '') + displayBps.toFixed(2) + 'BP / ' + dollars +
        ' // T' + (sampledAt >= 0 ? '+' : '') + sampledAt.toFixed(0) + 'S // ' + timing
      ).setColor('#' + pointColor.toString(16).padStart(6, '0'));
    }

    onTape(message) {
      var batch = message.batch || [message];
      batch.forEach((trade) => {
        var side = String(trade.side).toUpperCase();
        this.tapeItems.push(side + ' ' + Number(trade.amount).toFixed(3) + ' @ ' + Number(trade.price).toFixed(2));
      });
      this.tapeItems = this.tapeItems.slice(-12);
      this.ticker.setText(this.tapeItems.join('     //     '));
      if (this.ticker.x + this.ticker.width < 0) this.ticker.x = W;
    }

    onRivals(rows) {
      var previous = this.rivalSnapshot;
      this.rivals = rows.slice(0, 5);
      this.rivalTexts.forEach((text, index) => {
        var row = this.rivals[index];
        if (!row) {
          text.setText('-- WAITING FOR +30S --').setColor('#8996b8');
          return;
        }
        var name = row.id === 'you' ? 'YOU' : String(row.label || row.id).slice(0, 8);
        var score = row.avg_bps === null || row.avg_bps === undefined
          ? '--.--' : (Number(row.avg_bps) >= 0 ? '+' : '') + Number(row.avg_bps).toFixed(2);
        var rank = row.rank === null || row.rank === undefined ? '--' : String(row.rank).padStart(2, '0');
        var line = rank + ' ' + name.padEnd(8, ' ') + ' ' + score.padStart(6, ' ') + ' ' +
          String(Number(row.trades) || 0).padStart(2, '0');
        var color = row.id === 'you' ? '#24d6df' : row.id === 'maker' ? '#ffd166' : '#f4f1de';
        text.setText(line).setColor(color);
      });

      var player = this.rivals.find((row) => row.id === 'you');
      var ranked = this.rivals.filter((row) => row.avg_bps !== null && row.avg_bps !== undefined);
      if (!player || player.avg_bps === null || player.avg_bps === undefined) {
        this.rivalSummaryText.setText('YOU: FIRST RESULT AT +30S').setColor('#24d6df');
      } else if (ranked.length && ranked[0].id === 'you') {
        var runnerUp = ranked[1];
        var lead = runnerUp ? Number(player.avg_bps) - Number(runnerUp.avg_bps) : 0;
        this.rivalSummaryText.setText('YOU LEAD BY ' + lead.toFixed(2) + ' BP').setColor('#62e6a7');
      } else {
        var gap = ranked.length ? Number(ranked[0].avg_bps) - Number(player.avg_bps) : 0;
        this.rivalSummaryText.setText(
          'YOU #' + player.rank + ' // ' + gap.toFixed(2) + ' BP OFF LEAD'
        ).setColor('#ffd166');
      }
      var oldPlayer = previous.you;
      var playerChanged = oldPlayer && player && oldPlayer.avg_bps !== null &&
        oldPlayer.avg_bps !== undefined && player.avg_bps !== null && player.avg_bps !== undefined &&
        Math.abs(Number(player.avg_bps) - Number(oldPlayer.avg_bps)) >= 0.01;
      this.refreshBotEmotions(previous, playerChanged);
      this.rivalSnapshot = {};
      this.rivals.forEach((row) => { this.rivalSnapshot[row.id] = Object.assign({}, row); });
      this.showBotInfo(this.focusedBot);
    }

    quoteFresh() {
      return this.connected && this.lastQuote && Date.now() - Date.parse(this.lastQuote.ts) <= 5000;
    }

    async fireTrade(side) {
      if (!this.canTrade() || this.placing) return;
      unlockAudio(this);
      this.placing = true;
      this.cooldownUntil = Date.now() + this.cooldownMs;
      this.sound.play('click');
      this.launchProjectile(side);
      try {
        var response = await fetch('/api/trade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ handle: this.handle, symbol: this.symbol, side: side })
        });
        var result = await response.json();
        if (!response.ok) {
          var retryAfter = Number(response.headers.get('Retry-After'));
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            this.cooldownUntil = Date.now() + retryAfter * 1000;
          } else {
            this.cooldownUntil = 0;
          }
          this.toast(response.status === 409 ? 'MARKET WENT HOME' : String(result.detail || 'ORDER REJECTED').toUpperCase());
          if (response.status === 409) this.connected = false;
          return;
        }
        this.sound.play('trade');
        this.pending.push({
          fill_ts: result.fill_ts, price: Number(result.price), amount: Number(result.amount),
          side: side, symbol: this.symbol
        });
        this.settledFocus = null;
        this.selectedFillTs = result.fill_ts;
        this.persist();
        if (this.chartMode === 'markout') this.fetchMarkoutCurve(this.pending[this.pending.length - 1], true);
        this.drawChart();
      } catch (_) {
        this.connected = false;
        this.toast('WIRE DOWN. ORDER NOT SENT.');
      } finally {
        this.placing = false;
      }
    }

    canTrade() {
      return this.quoteFresh() && this.pending.length < 3 &&
        Date.now() >= this.cooldownUntil && !this.sessionOver;
    }

    updateCooldown() {
      var remainingMs = Math.max(0, this.cooldownUntil - Date.now());
      var cooling = remainingMs > 0;
      if (cooling) {
        this.cooldownText.setText((remainingMs / 1000).toFixed(1) + 'S').setColor('#ffd166');
        this.cooldownFill.setFillStyle(COLORS.gold).setDisplaySize(
          62 * Phaser.Math.Clamp(remainingMs / this.cooldownMs, 0, 1), 4
        );
        this.cooldownBox.setStrokeStyle(2, COLORS.gold);
        this.buyButton.label.setText('B  COOLDOWN');
        this.sellButton.label.setText('S  COOLDOWN');
      } else {
        this.cooldownText.setText('READY').setColor('#62e6a7');
        this.cooldownFill.setFillStyle(COLORS.green).setDisplaySize(62, 4);
        this.cooldownBox.setStrokeStyle(2, COLORS.green);
        this.buyButton.label.setText('B  BUY $10K');
        this.sellButton.label.setText('S  SELL $10K');
      }
    }

    launchProjectile(side) {
      var projectile = this.add.sprite(480, 397, 'props', 19).setScale(1.2)
        .setTint(side === 'buy' ? COLORS.green : COLORS.red).setDepth(20);
      this.tweens.add({
        targets: projectile, x: 480 + Phaser.Math.Between(-130, 130), y: 160,
        angle: side === 'buy' ? -35 : 35, duration: 340, ease: 'Quad.In',
        onComplete: () => {
          this.cameras.main.flash(60, side === 'buy' ? 98 : 239, side === 'buy' ? 230 : 71, side === 'buy' ? 167 : 111);
          projectile.destroy();
        }
      });
    }

    onSettlement(result) {
      var targetMs = Date.parse(result.fill_ts);
      var index = this.pending.findIndex((p) => p.fill_ts === result.fill_ts || Math.abs(Date.parse(p.fill_ts) - targetMs) < 2);
      if (index < 0) return;
      var settled = this.pending[index];
      this.pending.splice(index, 1);
      var bps = Number(result.markout_bps);
      var pnl = Number(result.pnl_usd);
      this.recentResults.unshift({ bps: bps, grade: result.grade });
      this.recentResults = this.recentResults.slice(0, 3);
      if (this.selectedFillTs === settled.fill_ts) {
        this.settledFocus = {
          trade: Object.assign({}, settled), final: true, bps: bps, grade: result.grade
        };
        this.selectedFillTs = this.pending.length ? this.pending[this.pending.length - 1].fill_ts : null;
        if (this.chartMode === 'markout') this.fetchMarkoutCurve(settled, true);
      }
      this.stats.trades += 1;
      this.stats.pnl += pnl;
      this.stats.bpsTotal += bps;
      if (result.grade === 'rekt') this.rektStreak += 1; else this.rektStreak = 0;
      this.state.rektStreak = this.rektStreak;
      this.animateScore(this.stats.pnl);
      this.updateRecentResults();
      this.payoff(result.grade, bps);
      this.persist();
      this.drawChart();
      this.updateShiftOverPanel();
    }

    animateScore(target) {
      var from = this.displayedPnl;
      this.tweens.addCounter({
        from: from, to: target, duration: 650, ease: 'Cubic.Out',
        onUpdate: (tween) => {
          this.displayedPnl = tween.getValue();
          this.drawScore(this.displayedPnl);
        },
        onComplete: () => { this.displayedPnl = target; this.drawScore(target); }
      });
    }

    drawScore(value) {
      var avg = this.stats.trades ? this.stats.bpsTotal / this.stats.trades : 0;
      this.scoreText.setText((value >= 0 ? '$+' : '$') + value.toFixed(2)).setColor(value >= 0 ? '#62e6a7' : '#ef476f');
      this.averageText.setText('AVG ' + (avg >= 0 ? '+' : '') + avg.toFixed(2) + ' BP');
      this.tradeCountText.setText(String(this.stats.trades) + ' SETTLED');
      this.updateRecentResults();
    }

    updateRecentResults() {
      if (!this.recentWidgets) return;
      this.recentWidgets.forEach((widget, i) => {
        var result = this.recentResults[i];
        if (!result) {
          widget.bg.setStrokeStyle(1, COLORS.purple).setAlpha(0.72);
          widget.label.setText('---').setColor('#8996b8');
          return;
        }
        var color = result.grade === 'informed' ? COLORS.green : result.grade === 'rekt' ? COLORS.red : COLORS.gold;
        var suffix = result.grade === 'informed' ? 'I' : result.grade === 'rekt' ? 'R' : 'S';
        widget.bg.setStrokeStyle(2, color).setAlpha(1);
        widget.label.setText((result.bps >= 0 ? '+' : '') + Number(result.bps).toFixed(1) + ' ' + suffix)
          .setColor('#' + color.toString(16).padStart(6, '0'));
      });
    }

    payoff(grade, bps) {
      this.taunt(grade);
      this.reactToPlayer(grade);
      if (grade === 'informed') this.informedFx(bps);
      else if (grade === 'rekt') this.rektFx(bps);
      else this.spreadFx(bps);
    }

    taunt(grade) {
      var choices = COPY[grade];
      var pick;
      do { pick = Phaser.Utils.Array.GetRandom(choices); } while (pick === this.lastTaunt[grade] && choices.length > 1);
      this.lastTaunt[grade] = pick;
      this.toast(pick, grade === 'rekt' ? COLORS.red : grade === 'informed' ? COLORS.green : COLORS.gold, 3700);
    }

    informedFx() {
      this.sound.play('win');
      for (var i = 0; i < 24; i += 1) {
        var coin = this.add.sprite(480, 365, 'props', 0).play('coin-spin').setScale(Phaser.Math.FloatBetween(0.6, 1.2)).setDepth(45);
        this.tweens.add({
          targets: coin, x: 480 + Phaser.Math.Between(-250, 250), y: Phaser.Math.Between(95, 360),
          angle: Phaser.Math.Between(-180, 180), alpha: 0, duration: Phaser.Math.Between(700, 1300),
          ease: 'Cubic.Out', onComplete: () => coin.destroy()
        });
      }
      var crack = this.add.sprite(135, 250, 'props', 17).setScale(2).setDepth(30);
      this.tweens.add({ targets: crack, alpha: 0, delay: 1400, duration: 500, onComplete: () => crack.destroy() });
    }

    rektFx() {
      this.sound.play('rekt');
      this.cameras.main.shake(380, 0.014);
      this.redFlash.setAlpha(0.52);
      this.tweens.add({ targets: this.redFlash, alpha: 0, duration: 500 });
      var stamp = txt(this, 480, 205, 'REKT', 62, '#ef476f').setDepth(75).setAngle(-7).setScale(3);
      stamp.setStroke('#f4f1de', 5);
      this.tweens.add({ targets: stamp, scale: 1, duration: 230, ease: 'Back.Out', onComplete: () => {
        this.tweens.add({ targets: stamp, alpha: 0, delay: 750, duration: 220, onComplete: () => stamp.destroy() });
      } });
      var plate = this.add.sprite(150, 307, 'props', 12).setScale(2.1).setDepth(34);
      var fish = this.add.sprite(480, 405, 'props', 8).play('fish-flop').setScale(1.6).setDepth(35);
      this.tweens.add({ targets: fish, x: 150, y: 290, angle: 720, duration: 750, ease: 'Quad.InOut', onComplete: () => {
        this.tweens.add({ targets: [fish, plate], alpha: 0, delay: 900, duration: 400, onComplete: () => { fish.destroy(); plate.destroy(); } });
      } });
      this.tweens.add({ targets: this.chips, scaleX: this.chips.scaleX + 0.22, scaleY: this.chips.scaleY + 0.22, duration: 350, ease: 'Back.Out' });
      if (this.rektStreak >= 3) this.sharkFx();
    }

    spreadFx() {
      this.sound.play('spread');
      var label = txt(this, 480, 205, 'SPREAD PAID', 23, '#ffd166').setDepth(60);
      this.tweens.add({ targets: label, y: 185, alpha: 0, duration: 1200, ease: 'Sine.Out', onComplete: () => label.destroy() });
    }

    sharkFx() {
      var shark = this.add.sprite(285, 413, 'props', 13).play('shark-circle').setScale(1.8).setDepth(31);
      var path = new Phaser.Curves.Ellipse(480, 405, 210, 66);
      var follower = { t: 0 };
      this.tweens.add({
        targets: follower, t: 1, duration: 3500, repeat: 1,
        onUpdate: () => {
          var point = path.getPoint(follower.t);
          shark.setPosition(point.x, point.y);
          shark.setFlipX(follower.t > 0.25 && follower.t < 0.75);
        },
        onComplete: () => shark.destroy()
      });
    }

    speechBubble(actorName, message) {
      if (this.speech) {
        this.speech.bubble.destroy();
        this.speech.label.destroy();
        if (this.speech.timer) this.speech.timer.remove(false);
      }
      var actor = this.actors[actorName];
      var x = actor.x;
      var y = 338;
      var bubble = this.add.sprite(x, y, 'props', 18).setScale(4.35, 1.9).setDepth(50);
      var label = txt(this, x, y - 2, message, 6, '#0d1021').setDepth(51).setWordWrapWidth(108);
      var timer = this.time.delayedCall(3400, () => {
        this.tweens.add({ targets: [bubble, label], alpha: 0, duration: 220, onComplete: () => {
          bubble.destroy(); label.destroy(); this.speech = null;
        } });
      });
      this.speech = { bubble: bubble, label: label, timer: timer };
    }

    toast(message, color, duration) {
      if (this.toastGroup) this.toastGroup.destroy(true);
      var bg = this.add.rectangle(480, 258, 610, 44, COLORS.black, 0.94).setStrokeStyle(3, color || COLORS.magenta);
      var label = txt(this, 480, 258, message, message.length > 45 ? 7 : 9, '#f4f1de');
      var group = this.add.container(0, 0, [bg, label]).setDepth(65);
      this.toastGroup = group;
      group.setScale(0.8);
      this.tweens.add({ targets: group, scale: 1, duration: 140, ease: 'Back.Out' });
      this.time.delayedCall(duration || 2000, () => {
        if (this.toastGroup !== group) return;
        var target = group;
        this.toastGroup = null;
        this.tweens.add({ targets: target, alpha: 0, y: -10, duration: 220, onComplete: () => target.destroy(true) });
      });
    }

    updatePending() {
      var selected = this.selectedTrade();
      this.pendingWidgets.forEach((widget, i) => {
        var trade = this.pending[i];
        if (!trade) {
          widget.time.setVisible(false);
          widget.gauge.setAlpha(0.28);
          widget.marker.setVisible(false);
          widget.selector.setText(' ');
          widget.side.setText('SLOT ' + (i + 1)).setColor('#8996b8');
          widget.value.setText('READY').setColor('#8996b8');
          widget.bg.setStrokeStyle(1, COLORS.purple).setAlpha(0.68);
          return;
        }
        var elapsed = Date.now() - Date.parse(trade.fill_ts);
        var remaining = Math.max(0, 30 - elapsed / 1000);
        var bps = this.liveMarkout(trade);
        var color = bps >= 2 ? COLORS.green : bps <= -2 ? COLORS.red : COLORS.gold;
        var active = trade === selected;
        var markerX = 320 + (Phaser.Math.Clamp(bps, -10, 10) + 10) / 20 * 240;
        var overflow = bps > 10 ? '>' : bps < -10 ? '<' : '';
        widget.time.setVisible(true).setFillStyle(COLORS.cyan, 0.85);
        widget.time.displayWidth = 508 * Phaser.Math.Clamp(remaining / 30, 0, 1);
        widget.gauge.setAlpha(1);
        widget.marker.setVisible(true).setX(markerX).setFillStyle(color);
        widget.selector.setText(active ? '>' : ' ');
        widget.side.setText((trade.side === 'buy' ? 'B' : 'S') + (i + 1) + ' ' +
          (remaining > 0 ? remaining.toFixed(1) + 'S' : 'GRADING')).setColor(active ? '#f4f1de' : '#8996b8');
        widget.value.setText(
          overflow + (bps >= 0 ? '+' : '') + bps.toFixed(2) + 'BP ' +
          (bps >= 0 ? '+$' : '-$') + Math.abs(bps).toFixed(2)
        ).setColor('#' + color.toString(16).padStart(6, '0'));
        widget.bg.setStrokeStyle(active ? 2 : 1, active ? COLORS.gold : COLORS.purple).setAlpha(1);
      });
    }

    persist() {
      this.state.handle = this.handle;
      this.state.symbol = this.symbol;
      this.state.pending = this.pending;
      this.state.stats = this.stats;
      this.state.recent = this.recentResults;
      this.state.sessionStarted = this.sessionStarted;
      this.state.rektStreak = this.rektStreak;
      saveState(this.state);
    }

    updateShiftOverPanel() {
      if (!this.shiftOverGroup) return;
      var avg = this.stats.trades ? this.stats.bpsTotal / this.stats.trades : 0;
      this.shiftOverScore.setText((this.stats.pnl >= 0 ? '$+' : '$') + this.stats.pnl.toFixed(2))
        .setColor(this.stats.pnl >= 0 ? '#62e6a7' : '#ef476f');
      this.shiftOverStats.setText(
        this.stats.trades + ' SETTLED  //  AVG ' + (avg >= 0 ? '+' : '') + avg.toFixed(2) + ' BP'
      );
      if (this.pending.length) {
        var noun = this.pending.length === 1 ? 'BET' : 'BETS';
        this.shiftOverPending.setText('SETTLING ' + this.pending.length + ' OPEN ' + noun + '...').setColor('#24d6df');
        this.shiftRestartButton.label.setText('WAITING FOR ' + this.pending.length + ' ' + noun);
        this.shiftRestartButton.setEnabled(false);
      } else {
        this.shiftOverPending.setText('ALL BETS SETTLED // FINAL SCORE LOCKED').setColor('#62e6a7');
        this.shiftRestartButton.label.setText('START NEW SHIFT');
        this.shiftRestartButton.setEnabled(true);
      }
    }

    startNewShift() {
      if (this.pending.length) return;
      this.sound.play('click');
      var state = freshState();
      state.handle = this.handle;
      state.symbol = this.symbol;
      saveState(state);
      // Arena shutdown normally persists its in-memory state. Do not let that
      // write the just-expired timestamp back over this explicit reset.
      this.skipShutdownPersist = true;
      this.scene.start('Attract');
    }

    finishSession() {
      if (this.sessionOver) return;
      this.sessionOver = true;
      this.shiftOverDim = this.add.rectangle(W / 2, H / 2, W, H, COLORS.black, 0.74)
        .setDepth(80).setInteractive();
      var card = this.add.rectangle(0, 0, 640, 320, COLORS.black, 0.98)
        .setStrokeStyle(4, COLORS.gold);
      var inner = this.add.rectangle(0, 0, 620, 300, COLORS.ink, 0.78)
        .setStrokeStyle(1, COLORS.magenta);
      var title = txt(this, 0, -116, 'SHIFT COMPLETE', 23, '#ffd166');
      var subtitle = txt(this, 0, -82, '@' + this.handle + ' // ' + this.symbol, 8, '#8996b8');
      this.shiftOverScore = txt(this, 0, -42, '$+0.00', 21, '#62e6a7');
      this.shiftOverStats = txt(this, 0, -4, '', 9, '#f4f1de');
      this.shiftOverPending = txt(this, 0, 29, '', 9, '#24d6df');
      this.shiftRestartButton = neonButton(this, 0, 84, 390, 62, 'START NEW SHIFT', COLORS.gold,
        () => this.startNewShift());
      var hint = txt(this, 0, 132, 'THE NEXT SHIFT RESETS YOUR SCORE', 8, '#8996b8');
      this.shiftOverGroup = this.add.container(480, 270, [
        card, inner, title, subtitle, this.shiftOverScore, this.shiftOverStats,
        this.shiftOverPending, this.shiftRestartButton, hint
      ]).setDepth(81).setScale(0.88);
      this.tweens.add({ targets: this.shiftOverGroup, scale: 1, duration: 220, ease: 'Back.Out' });
      this.updateShiftOverPanel();
    }

    update(_time, delta) {
      this.ticker.x -= delta * 0.075;
      if (this.ticker.x + this.ticker.width < 0) this.ticker.x = W;
      this.updatePending();
      this.updateCooldown();
      var liveFocus = this.chartMode === 'markout' ? this.markoutFocusTrade() : null;
      if (liveFocus && !liveFocus.final && _time - this.lastMarkoutRedraw >= 100) {
        this.lastMarkoutRedraw = _time;
        this.drawChart();
      }
      if (liveFocus && !liveFocus.final && _time - this.lastMarkoutRefresh >= 1000) {
        this.lastMarkoutRefresh = _time;
        this.fetchMarkoutCurve(liveFocus.trade, false);
      }
      var remaining = Math.max(0, SHIFT_DURATION_MS - (Date.now() - this.sessionStarted));
      var totalSeconds = Math.ceil(remaining / 1000);
      var minutes = Math.floor(totalSeconds / 60);
      var seconds = totalSeconds % 60;
      var urgent = remaining > 0 && remaining <= 10000;
      var timerColor = urgent ? '#ef476f' : remaining <= 0 ? '#ffd166' : '#24d6df';
      var timerNumber = urgent ? COLORS.red : remaining <= 0 ? COLORS.gold : COLORS.cyan;
      this.timerText.setText(String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0'))
        .setColor(timerColor);
      this.shiftBox.setStrokeStyle(2, timerNumber);
      this.shiftFill.setFillStyle(timerNumber).setVisible(remaining > 0).setDisplaySize(
        104 * Phaser.Math.Clamp(remaining / SHIFT_DURATION_MS, 0, 1), 4
      );
      if (remaining <= 0) this.finishSession();

      var fresh = this.quoteFresh();
      var enabled = this.canTrade();
      this.buyButton.setEnabled(enabled);
      this.sellButton.setEnabled(enabled);
      if (!fresh) {
        this.offlineText.setText(this.connected ? 'MARKET OFFLINE' : 'RECONNECTING...').setColor('#ef476f');
        this.offlineText.setAlpha(0.45 + Math.sin(Date.now() / 150) * 0.35);
      } else if (this.pending.length >= 3) {
        this.offlineText.setText('BOOK FULL // WAIT FOR THE MARKET').setColor('#ffd166').setAlpha(1);
      } else if (Date.now() < this.cooldownUntil) {
        this.offlineText.setText('COOLDOWN ' + ((this.cooldownUntil - Date.now()) / 1000).toFixed(1) + 's').setColor('#ffd166').setAlpha(1);
      } else if (this.sessionOver) {
        this.offlineText.setText('SHIFT OVER').setColor('#ffd166').setAlpha(1);
      } else {
        this.offlineText.setText('MARKET LIVE // CHOOSE POORLY').setColor('#62e6a7').setAlpha(1);
      }
    }

    cleanup() {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      if (this.socket) {
        this.socket.onclose = null;
        this.socket.close();
      }
      if (this.keys) {
        this.keys.B.removeAllListeners();
        this.keys.S.removeAllListeners();
        this.keys.M.removeAllListeners();
      }
      if (!this.skipShutdownPersist) this.persist();
    }
  }

  var config = {
    type: Phaser.AUTO,
    parent: 'game',
    width: W,
    height: H,
    resolution: 2,
    backgroundColor: '#0d1021',
    pixelArt: true,
    roundPixels: true,
    antialias: false,
    audio: { disableWebAudio: false },
    scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
    scene: [Attract, Arena, Tutorial]
  };

  var fontReady = Promise.resolve();
  if (document.fonts && document.fonts.load) {
    // The only DOM user of PressStart is hidden until the attract screen asks
    // for a handle. On an uncached Firefox load, document.fonts.ready can
    // therefore resolve without fetching this face; Phaser then rasterizes its
    // text with monospace before the font arrives. Request the exact face and
    // representative game glyphs before any canvas text is constructed.
    fontReady = document.fonts.load(
      '16px "' + FONT + '"',
      '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz@#$+-:./'
    ).then(function (faces) {
      if (!faces.length) throw new Error(FONT + ' font face was not loaded');
      return document.fonts.ready;
    });
  }
  fontReady.catch(function (error) {
    console.warn('Game font failed to load; using the browser fallback.', error);
  }).then(function () {
    window.marketMakersGame = new Phaser.Game(config);
  });
}());
