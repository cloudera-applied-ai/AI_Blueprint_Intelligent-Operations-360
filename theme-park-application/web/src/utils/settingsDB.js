
class SettingsDB {
  constructor() {
    this.dbName = 'MagicalAdventureSettings'
    this.dbVersion = 1
    this.storeName = 'settings'
    this.db = null
    this.encryptionKey = null
  }

  // Initialize database and encryption
  async init() {
    await this.initEncryption()
    await this.initDB()
  }

  async initEncryption() {
    // Try to get existing key from IndexedDB
    const keyDB = await this.openKeyDB()
    
    try {
      const existingKey = await this.getFromKeyDB(keyDB, 'encryptionKey')
      if (existingKey) {
        this.encryptionKey = await crypto.subtle.importKey(
          'raw',
          existingKey,
          'AES-GCM',
          false,
          ['encrypt', 'decrypt']
        )
      } else {
        // Generate new key
        this.encryptionKey = await crypto.subtle.generateKey(
          { name: 'AES-GCM', length: 256 },
          true,
          ['encrypt', 'decrypt']
        )
        
        // Store key in separate database
        const keyData = await crypto.subtle.exportKey('raw', this.encryptionKey)
        await this.storeInKeyDB(keyDB, 'encryptionKey', keyData)
      }
    } finally {
      keyDB.close()
    }
  }

  async openKeyDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('MagicalAdventureKeys', 1)
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
      
      request.onupgradeneeded = (event) => {
        const db = event.target.result
        if (!db.objectStoreNames.contains('keys')) {
          db.createObjectStore('keys')
        }
      }
    })
  }

  async getFromKeyDB(db, key) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['keys'], 'readonly')
      const store = transaction.objectStore('keys')
      const request = store.get(key)
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
  }

  async storeInKeyDB(db, key, value) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['keys'], 'readwrite')
      const store = transaction.objectStore('keys')
      const request = store.put(value, key)
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  }

  async initDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion)
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        this.db = request.result
        resolve()
      }
      
      request.onupgradeneeded = (event) => {
        const db = event.target.result
        
        // Create settings store
        if (!db.objectStoreNames.contains(this.storeName)) {
          const store = db.createObjectStore(this.storeName)
          
          // Create indexes for common queries
          store.createIndex('category', 'category', { unique: false })
          store.createIndex('timestamp', 'timestamp', { unique: false })
        }
      }
    })
  }

  async encrypt(data) {
    const encoder = new TextEncoder()
    const dataBuffer = encoder.encode(JSON.stringify(data))
    
    // Generate random IV
    const iv = crypto.getRandomValues(new Uint8Array(12))
    
    // Encrypt data
    const encryptedBuffer = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      this.encryptionKey,
      dataBuffer
    )
    
    // Combine IV and encrypted data
    const result = new Uint8Array(iv.length + encryptedBuffer.byteLength)
    result.set(iv)
    result.set(new Uint8Array(encryptedBuffer), iv.length)
    
    return result
  }

  async decrypt(encryptedData) {
    // Extract IV and encrypted data
    const iv = encryptedData.slice(0, 12)
    const data = encryptedData.slice(12)
    
    // Decrypt
    const decryptedBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      this.encryptionKey,
      data
    )
    
    // Convert back to string and parse
    const decoder = new TextDecoder()
    const decryptedText = decoder.decode(decryptedBuffer)
    return JSON.parse(decryptedText)
  }

  async saveSettings(settings) {
    if (!this.db) await this.init()
    
    const sensitiveFields = ['apiKey', 'password', 'token']
    const encryptedSettings = {}
    
    for (const [category, categorySettings] of Object.entries(settings)) {
      encryptedSettings[category] = {}
      
      for (const [key, value] of Object.entries(categorySettings)) {
        if (sensitiveFields.some(field => key.toLowerCase().includes(field))) {
          // Encrypt sensitive data
          encryptedSettings[category][key] = {
            encrypted: true,
            data: Array.from(await this.encrypt(value))
          }
        } else {
          // Store non-sensitive data as-is
          encryptedSettings[category][key] = value
        }
      }
    }
    
    // Add metadata
    const settingsRecord = {
      id: 'userSettings',
      data: encryptedSettings,
      timestamp: new Date().toISOString(),
      version: '1.0'
    }
    
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite')
      const store = transaction.objectStore(this.storeName)
      const request = store.put(settingsRecord, 'userSettings')
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  }

  async loadSettings() {
    if (!this.db) await this.init()
    
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readonly')
      const store = transaction.objectStore(this.storeName)
      const request = store.get('userSettings')
      
      request.onerror = () => reject(request.error)
      request.onsuccess = async () => {
        const result = request.result
        if (!result) {
          resolve(null)
          return
        }
        
        try {
          const decryptedSettings = {}
          
          for (const [category, categorySettings] of Object.entries(result.data)) {
            decryptedSettings[category] = {}
            
            for (const [key, value] of Object.entries(categorySettings)) {
              if (value && typeof value === 'object' && value.encrypted) {
                // Decrypt sensitive data
                const encryptedData = new Uint8Array(value.data)
                decryptedSettings[category][key] = await this.decrypt(encryptedData)
              } else {
                // Regular data
                decryptedSettings[category][key] = value
              }
            }
          }
          
          resolve(decryptedSettings)
        } catch (error) {
          console.error('Failed to decrypt settings:', error)
          resolve(null)
        }
      }
    })
  }

  async clearSettings() {
    if (!this.db) await this.init()
    
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite')
      const store = transaction.objectStore(this.storeName)
      const request = store.delete('userSettings')
      
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve()
    })
  }

  async exportSettings() {
    const settings = await this.loadSettings()
    if (!settings) return null
    
    // Return settings with sensitive fields masked for export
    const exportData = JSON.parse(JSON.stringify(settings))
    
    const maskSensitive = (obj) => {
      for (const [key, value] of Object.entries(obj)) {
        if (typeof value === 'object' && value !== null) {
          maskSensitive(value)
        } else if (key.toLowerCase().includes('apikey') || 
                  key.toLowerCase().includes('password') ||
                  key.toLowerCase().includes('token')) {
          obj[key] = '***MASKED***'
        }
      }
    }
    
    maskSensitive(exportData)
    return exportData
  }
}

export default new SettingsDB()