package com.sedat.smartdriveai

import androidx.core.content.FileProvider

/** Güncelleme APK'sını yükleyiciye vermek için ayrı bir FileProvider (Capacitor'unkiyle çakışmasın diye alt sınıf). */
class UpdateFileProvider : FileProvider()
