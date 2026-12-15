# R8 rules of the release build (contracts §196).
#
# Most of what must stay is kept by the libraries' own consumer rules: Capacitor (every Plugin class and
# its @PluginMethod / @PermissionCallback / @ActivityCallback members), SQLCipher (JNI), WorkManager
# (SyncWorker by name), OkHttp, ML Kit and Play services. Only what those do not cover goes here.

# Readable crash reports: Play takes mapping.txt from the bundle and restores the names; the line
# numbers have to be in the DEX for that.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Capacitor reads its annotations by reflection (the plugin's name, its permissions, its methods).
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault,InnerClasses,EnclosingMethod,Signature

# The bridge stays whole: it reads its annotations and their default values by reflection, and R8 drops
# the defaults of an annotation class nobody keeps. Capacitor's own consumer rules keep the plugins, not
# the annotations: checkPermissions() crashed on a null @Permission value (emulator, 2026-11-24).
-keep class com.getcapacitor.** { *; }

# Tink (androidx.security-crypto, through @capacitor-community/sqlite) names compile-only annotations.
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
