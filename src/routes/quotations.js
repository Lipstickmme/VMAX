'use strict';

const router = require('express').Router();
const ctrl = require('../controllers/quotationsController');

router.post('/preview', ctrl.preview);
router.post('/send', ctrl.send);

module.exports = router;
