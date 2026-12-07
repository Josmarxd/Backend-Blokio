const express = require('express');
const userController = require('../controllers/user.controller');
const requireAuth = require('../middleware/auth.middleware');

const router = express.Router();

router.use(requireAuth);
router.get('/me', userController.getProfile);
router.delete('/me', userController.deleteAccount);
router.put('/me/sync', userController.syncProfile);
router.get('/friends', userController.getFriends);
router.post('/friends/:friendId/gift', userController.sendDailyGift);
router.get('/friends/requests', userController.getFriendRequests);
router.post('/friends/request', userController.sendFriendRequest);
router.put('/friends/request/:id/accept', userController.acceptFriendRequest);
router.delete('/friends/request/:id', userController.rejectFriendRequest);
router.delete('/friends/:friendId', userController.removeFriend);
router.post('/:userId/block', userController.blockUser);
router.post('/:userId/report', userController.reportUser);
router.post('/me/friend-code', userController.registerFriendCode);
router.put('/me/notifications/token', userController.registerNotificationToken);
router.delete('/me/notifications/token', userController.removeNotificationToken);
router.post('/presence', userController.updatePresence);

module.exports = router;
