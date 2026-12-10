const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const User = require('../models/user');
const { authenticateToken } = require('../middleware/auth');
const { storeUploadedImage } = require('../utils/imageUpload');

// Any logged-in user's own account details. Previously there was no way
// to view or edit this once registered - only the forgot-password flow
// ever touched an account after signup.
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('name email phone address role profilePicUrl notificationPrefs');
    if (!user) return res.status(404).json({ success: false, message: 'Account not found' });
    res.json({ success: true, user });
  } catch (err) {
    console.error('account/me error:', err);
    res.status(500).json({ success: false, message: 'Could not load your account.' });
  }
});

router.patch('/me', authenticateToken, async (req, res) => {
  try {
    const { name, phone, address, profilePicUrl, notificationPrefs } = req.body;
    const update = {};
    if (typeof name === 'string' && name.trim()) update.name = name.trim().slice(0, 100);
    if (typeof phone === 'string' && phone.trim()) {
      if (!/^\+?[\d\s\-()]{7,20}$/.test(phone.trim())) {
        return res.status(400).json({ success: false, message: 'Please enter a valid phone number, e.g. +263 77 123 4567.' });
      }
      update.phone = phone.trim();
    }
    if (typeof address === 'string' && address.trim()) update.address = address.trim().slice(0, 200);
    if (notificationPrefs && typeof notificationPrefs === 'object') {
      for (const k of ['email', 'sms', 'newsletter']) {
        if (typeof notificationPrefs[k] === 'boolean') update['notificationPrefs.' + k] = notificationPrefs[k];
      }
    }
    // Unlike name/phone/address, an empty string here is a valid, meaningful
    // update - it's how "remove my profile picture" would work - so it's
    // not filtered out the same way a blank name would be.
    if (typeof profilePicUrl === 'string') {
      // Only our own uploads or a normal web link - blocks javascript:/data: URLs.
      if (profilePicUrl !== '' && !/^(https?:\/\/|\/uploads\/|\/api\/media\/)/i.test(profilePicUrl)) {
        return res.status(400).json({ success: false, message: 'Profile picture must be an uploaded image or an http(s) link.' });
      }
      update.profilePicUrl = profilePicUrl;
    }

    const user = await User.findByIdAndUpdate(req.user.id, update, { new: true })
      .select('name email phone address role profilePicUrl notificationPrefs');
    res.json({ success: true, user });
  } catch (err) {
    console.error('account PATCH /me error:', err);
    res.status(500).json({ success: false, message: 'Could not save your changes. Please try again.' });
  }
});

// Profile picture upload for ANY logged-in account, not just merchants -
// merchant.html already had its own /api/merchant/upload-image (kept, since
// merchant also uses uploads for catalog item photos), but customers,
// drivers, and admins previously had no way to upload one at all even
// though the User model has always had a profilePicUrl field.
router.post('/upload-image', authenticateToken, async (req, res) => {
  try {
    const url = await storeUploadedImage(req, res);
    res.json({ success: true, url });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.message });
  }
});

// Changing a password while logged in - requires the current password,
// unlike the forgot-password flow which uses an emailed code instead.
router.patch('/password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'Current and new password are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters.' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ success: false, message: 'Your new password must be different from the current one.' });
    }

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: 'Account not found' });

    const matches = await bcrypt.compare(currentPassword, user.password);
    if (!matches) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Referral program summary for the logged-in user's own account - their
// shareable code, credit balance, and how many people have signed up
// using it. Doesn't require a role check since every account type can
// refer friends (a driver or merchant might just as easily refer a
// customer as vice versa).
router.get('/referral', authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('referralCode referralCredit referredBy hasCompletedFirstOrder email');
    if (!user) return res.status(404).json({ success: false, message: 'Account not found' });

    // Demo/seed accounts predate the referral program and may not have a
    // code yet - generate one on first request rather than leaving it null.
    if (!user.referralCode) {
      const base = (user.email || 'USER').replace(/[^a-zA-Z]/g, '').slice(0, 5).toUpperCase() || 'USER';
      user.referralCode = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
      await user.save();
    }

    const referredCount = await User.countDocuments({ referredBy: user.email });

    res.json({
      success: true,
      referralCode: user.referralCode,
      referralCredit: user.referralCredit,
      referredCount,
      // Lets the checkout page show the 10% first-order discount preview
      // without duplicating the eligibility rule from routes/orders.js.
      firstOrderDiscountEligible: !!(user.referredBy && !user.hasCompletedFirstOrder)
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
